/**
 * PERF.4 — first-look hitch: prewarm the GPU while portal space covers the
 * screen.
 *
 * three.js compiles a material's shader program, uploads its textures, and
 * uploads a mesh's geometry lazily, the first frame each one is DRAWN. After
 * login / teleport the world renders only the arrival heading, so the first
 * camera sweep compiles and uploads everything else (SwiftShader probe:
 * programs 81→155, geometries 1243→2101, textures 391→560 on the first
 * sweep; real GPU, Apple M3 Max: 2-3 frames over 100 ms, max 375 ms, in the
 * turning phase only). The transparent fix is to pay that cost while the
 * portal-space overlay (GameUI.showPortalSpace, an
 * opaque full-screen layer over the world canvas) still hides the world:
 *
 *   1. renderer.compileAsync(scene, camera) — every material's program, with
 *      KHR_parallel_shader_compile doing the links off the main thread where
 *      the driver has it;
 *   2. renderer.initTexture for every texture any material in the scene
 *      references (covers degrade / LOD meshes that are not drawn yet), a
 *      bounded amount a frame (below) while the links run;
 *   3. once both are done, one tiny-scissor render per frame from the
 *      camera's own position at WARM_HEADINGS yaw headings (plus one looking
 *      down), with a wide warm frustum, so every mesh in the loaded ring gets its geometry uploaded
 *      and each program's first-use bookkeeping done.
 *
 * Nothing visible changes: the scene graph, camera, and materials are never
 * modified (the warm passes use a private camera), and the renderer's render
 * target and scissor state are restored after each pass. The warm passes
 * only draw into a 1×1 scissor of the world canvas while it is covered, and
 * the next regular frame clears and repaints it.
 *
 * The prewarm only holds if the programs it compiles are the ones later
 * frames use. They were not at first (live M3 Max probe with
 * measure-perf --program-keys): three.js keys every lit program on
 * numPointLights, and DatLightBudget's enabled count followed cell
 * visibility, so a camera turn cycled the scene through 0/8/9/16/…/41 point
 * lights and recompiled every visible material at each count, prewarmed or
 * not. DatLightBudget's fixedLightCount (main.ts) pins that total, which is
 * what makes these compiles stick.
 *
 * Content that exists before any cover (the sky objects, built at boot or
 * behind character select) is queued with `precompile`: its programs compile
 * on the next uncovered frame, while the player is still at character select.
 * Otherwise the first cover-time warm (the login portal-space gate) is what
 * compiles them, and the sky's lit programs alone held the warm login gate
 * ~2 s (RELEASE.streaming-charselect-weight, 2026-10-05: one rendered frame
 * in 8 s of gate on SwiftShader; 2.6 s vs 0.5 s on the real GPU). The queue
 * drains after the frame's DatLightBudget update, so the programs carry the
 * pinned point-light total every later frame keys on. (There is one sun
 * state: a cell's no-sun pass is a material kind, `cellobject`, not a light
 * count; models/PlayWarmSet holds those.)
 *
 * Without KHR_parallel_shader_compile (Firefox has none: PERF.firefox-cover-
 * compile-stall) compileAsync is no help: three.js reports every program
 * ready at once, and the first draw that reads a program's uniforms waits for
 * its link, so the warm's first sweep pass waited for EVERY link in one
 * frame. Production, 2026-10-22, Firefox 158 / ANGLE D3D11 on Intel HD: about
 * 2.7 s in the warm phase (compileMs 2722, programsCreated 17) in one frame,
 * the portal-space tunnel (its own context, drawn from the same main thread)
 * frozen with it, and a new player closed the tab 14 s after entering. There
 * the warm is sliced instead (SlicedWarmJob): textures, then the scene's
 * objects in batches holding at most one material the job has not compiled,
 * each batch through renderer.compile against the scene's own lights (the
 * programs compile(scene) makes, keyed on DatLightBudget's pinned point-light
 * total), each new program's link waited for at once (getUniforms) so its
 * cost lands in that frame and not in a later draw. A frame stops after
 * WARM_SLICE_BUDGET_MS; the tunnel draws between frames.
 *
 * OBS.gtx960-context-lost (2027-01-01): with the extension the textures were
 * all uploaded in the frame that started the compiles. Production: a GTX 960
 * (D3D11) lost the GPU 1.4-5.9 s after a teleport, three times, with 278-1131
 * textures made in the 2-3 s before; Windows resets a GPU that answers nothing
 * for 2 s. Not proven to be the cause, but nothing needs that burst, so the
 * same SlicedWarmJob uploads them there too (textures only; compileAsync has
 * the programs), at most WARM_SLICE_BUDGET_MS and WARM_UPLOAD_BYTES a frame.
 * The compile goes first: its links run beside the uploads, and the sweep
 * waits for both (a sweep draw would upload the rest in one frame). Nothing
 * holds the tunnel for it (`slicing` stays false): what is left when the
 * cover ends uploads on its first draw.
 *
 * The scene at cover time does not hold every program play needs
 * (PERF.cellobject-prewarm): a `cellobject` material exists only once
 * something draws in an env cell, a faded copy only once a part fades, and on
 * Windows / D3D11 each such program linked in play cost up to 1.3 s (the
 * vertex stage loops the whole light pool). `warmSet` (models/PlayWarmSet: a
 * fixed 32 drawables, never in the scene) is compiled by every cover warm
 * against the scene's lights and fog: with KHR_parallel_shader_compile as a
 * second compileAsync the sweep does not wait for; without it as extra units
 * of the sliced warm, one link a frame, after the scene's own programs. Each
 * drawable's play-time upload program (the override material, per object
 * kind) is compiled with it.
 *
 * Outside the cover (landblocks streaming in during play) the frame's newly
 * added subtrees get one compileAsync together, only when
 * KHR_parallel_shader_compile makes it non-blocking, and one 1×1-scissor draw of just those subtrees with an unlit
 * override material, which uploads its geometry at arrival, spread across
 * the streamer's budgeted frames, instead of all at once on the first turn
 * that reveals it. Textures are not pre-uploaded during play: that is a
 * synchronous upload either way.
 */
import * as THREE from 'three';

/** The subset of THREE.WebGLRenderer the warmup drives (fakeable in tests). */
export interface WarmupRenderer {
  /** Synchronous program creation (three.js queues compile + link; nothing waits for them). */
  compile(scene: THREE.Object3D, camera: THREE.Camera, targetScene?: THREE.Scene | null): unknown;
  compileAsync(scene: THREE.Object3D, camera: THREE.Camera, targetScene?: THREE.Scene | null): Promise<unknown>;
  initTexture(texture: THREE.Texture): void;
  render(scene: THREE.Object3D, camera: THREE.Camera): void;
  getRenderTarget(): THREE.WebGLRenderTarget | null;
  setRenderTarget(target: THREE.WebGLRenderTarget | null): void;
  getScissor(target: THREE.Vector4): THREE.Vector4;
  setScissor(x: number, y: number, width: number, height: number): void;
  getScissorTest(): boolean;
  setScissorTest(enable: boolean): void;
  readonly extensions: { has(name: string): boolean };
  /** three.js's per-object GPU state: a texture's `__version` is the version it was last uploaded at. */
  readonly properties?: { get(object: unknown): unknown };
  /** three.js's live programs (renderer.info.programs); getUniforms() waits for a program's link and reads it. */
  readonly info: { programs: ReadonlyArray<WarmupProgram> | null };
}

/** The part of a three.js WebGLProgram the sliced warm uses. */
export interface WarmupProgram {
  getUniforms(): unknown;
}

export interface RendererWarmupOptions {
  /** True while an opaque loading cover (portal space) hides the world canvas. */
  isCovered: () => boolean;
  /**
   * The renderer's WebGL context is lost (BUG.warmup-on-lost-context). Nothing is warmed then: a lost context
   * links nothing, and three.js's compileAsync polls every 10 ms until its programs are ready, which on a lost
   * context is never, one more poller for each frame that streamed something in. A hidden tab an agent drives
   * keeps streaming for as long as the loss lasts (prod 2026-12-20: 51 min). A restored context is rebuilt by
   * three.js at the next draw; the next cover warms the scene again.
   */
  isContextLost?: () => boolean;
  /**
   * A number that changes whenever world content is added (models placed,
   * scene children). The cover-time warm re-runs when it moves, once it has
   * been stable for QUIET_MS.
   */
  contentVersion: () => number;
  /** Wall clock (ms) for the sliced warm's per-frame budget; performance.now by default. */
  clock?: () => number;
  /**
   * Another material `object` will draw with in this world for `material`
   * (main.ts: a server object's faded copy, ObjectTranslucency
   * fadedMaterialVariant), or null. The sliced cover warm compiles it on the
   * object, once per base material, after the scene itself.
   */
  variantFor?: (object: THREE.Object3D, material: THREE.Material) => THREE.Material | null;
  /**
   * Drawables outside the scene whose programs play will need and no scene
   * holds at cover time (main.ts: models/PlayWarmSet, the `cellobject` and
   * faded variants). Every cover warm compiles them against the scene's
   * lights and fog; they are never drawn. The same objects each call.
   */
  warmSet?: () => readonly THREE.Object3D[];
}

/** Yaw headings the warm sweep renders (each covers WARM_H_FOV_DEG > 360/N). */
export const WARM_HEADINGS = 4;
/** Warm frustum: vertical FOV and aspect → horizontal FOV ≈ 100°, so 4 headings overlap. */
export const WARM_V_FOV_DEG = 90;
export const WARM_ASPECT = 1.2;
/** Pitch of the extra look-down pass (radians; −π/2 is straight down). */
export const WARM_DOWN_PITCH = -Math.PI * 0.4;
/** Content must be unchanged this long before a cover-time warm starts. */
export const QUIET_MS = 250;
/** ...unless the cover has been up this long without a warm (streaming never pauses). */
export const MAX_WAIT_MS = 1000;
export const PARALLEL_COMPILE_EXT = 'KHR_parallel_shader_compile';
/** Half-size (m) of the play-time upload camera's box: past any landscape draw distance (25 blocks × 192 m). */
export const UPLOAD_HALF_EXTENT = 6000;
/**
 * Main-thread ms a frame spends on a sliced warm (no KHR_parallel_shader_compile)
 * before it stops: half a 60 Hz frame. Every frame makes some progress, so a
 * program whose link alone takes longer overruns it by that one link.
 */
export const WARM_SLICE_BUDGET_MS = 8;
/**
 * The most texture data (bytes, mip chain included) a parallel-compile cover
 * warm hands the driver in one frame. initTexture returns before the GPU
 * process has done the work, so the clock alone bounds nothing. The mean
 * end-of-retail surface texture is ~200 KB as RGBA with mips (7,221 portal
 * DAT 0x05 entries), so the 278-1131 new textures of the lost GTX 960 frames
 * are ~55-220 MB: 7-28 frames, 0.1-0.5 s at 60 fps, inside the 2 s the tunnel
 * always has left at an arrival (TELEPORT_ANIM_MIN_CONTINUE_TIME).
 */
export const WARM_UPLOAD_BYTES = 8 * 1024 * 1024;
/** What a small texture counts as at least: each is its own allocation in the driver whatever its size. */
export const WARM_UPLOAD_MIN_TEXTURE_BYTES = 64 * 1024;
/**
 * The most drawables the play-time warm takes in one frame (whole subtrees; one subtree always): a burst of
 * arrivals (a crowd of creatures, a block's pool families) spreads over frames instead of one long one.
 */
export const WARM_PLAY_MAX_DRAWABLES = 512;
/** The most objects in one sliced-warm compile batch (the runs of already-compiled materials between new ones). */
export const WARM_SLICE_MAX_OBJECTS = 512;

/**
 * `uploading` / `compiling`: a parallel-compile cover warm with textures left to upload / only links to wait for.
 * `slicing`: a sliced one (no KHR_parallel_shader_compile). The bridge's WARM_PHASES holds the same set.
 */
export const WARM_PHASES = ['idle', 'uploading', 'compiling', 'slicing', 'sweeping'] as const;
export type WarmPhase = typeof WARM_PHASES[number];

/** Bytes an upload of `t` hands the driver: its image (or its own mip chain), a third more when the GPU builds the chain. */
export function textureUploadBytes(t: THREE.Texture): number {
  const size = (i: { width?: number; height?: number; depth?: number; data?: { byteLength?: number } | null } | null | undefined): number =>
    i ? i.data?.byteLength ?? (i.width ?? 0) * (i.height ?? 0) * (i.depth ?? 1) * 4 : 0;
  const mips = t.mipmaps as Array<Parameters<typeof size>[0]> | undefined;
  let bytes = 0;
  if (mips && mips.length > 0) for (const m of mips) bytes += size(m);
  else {
    const image = t.image as unknown;
    for (const i of Array.isArray(image) ? image : [image]) bytes += size(i);
    if (t.generateMipmaps) bytes *= 4 / 3;
  }
  return Math.max(WARM_UPLOAD_MIN_TEXTURE_BYTES, bytes);
}

/** three.js would upload `t` now (WebGLTextures.setTexture2D's own test): uploaded and unchanged costs nothing. */
function needsUpload(r: WarmupRenderer, t: THREE.Texture): boolean {
  if (t.version === 0) return false;
  const uploaded = r.properties?.get(t) as { __version?: number } | undefined;
  return uploaded?.__version !== t.version;
}

/**
 * Textures disposed since a job queued them. Uploading one anyway would leave a GPU texture nobody disposes
 * again; if something still draws it, that draw uploads it. One shared listener, so a dropped job is not kept alive.
 */
const disposedWhileQueued = new WeakSet<THREE.Texture>();
const noteDisposed = (e: { target: THREE.Texture }): void => { disposedWhileQueued.add(e.target); };

/** Every texture-valued property of a material (map, normalMap, uniforms, ...). */
function collectMaterialTextures(material: THREE.Material, out: Set<THREE.Texture>): void {
  const m = material as unknown as Record<string, unknown>;
  for (const key in m) {
    const v = m[key];
    if (v && (v as THREE.Texture).isTexture) out.add(v as THREE.Texture);
  }
  const uniforms = (material as THREE.ShaderMaterial).uniforms;
  if (uniforms) {
    for (const key in uniforms) {
      const v = uniforms[key]?.value;
      if (v && (v as THREE.Texture).isTexture) out.add(v as THREE.Texture);
    }
  }
}

/**
 * A stand-in root that hands renderer.compile exactly the listed objects
 * (traverse visits them, not their children) and no lights of its own
 * (traverseVisible visits nothing), so compile(root, camera, scene) gathers
 * the lights once, from the scene, as compile(scene, camera) does. The
 * objects are never adopted: their parents and matrices are untouched.
 */
class WarmBatchRoot extends THREE.Object3D {
  items: THREE.Object3D[] = [];
  override traverse(callback: (object: THREE.Object3D) => unknown): void {
    for (const o of this.items) callback(o);
  }
  override traverseVisible(_callback: (object: THREE.Object3D) => unknown): void { /* no lights of its own */ }
}

/** What renderer.compile prepares a program for: a mesh, points, line or sprite with a material. */
function isDrawable(o: THREE.Object3D): boolean {
  const d = o as THREE.Object3D & { isMesh?: boolean; isPoints?: boolean; isLine?: boolean; isSprite?: boolean; material?: unknown };
  return !!(d.isMesh || d.isPoints || d.isLine || d.isSprite) && !!d.material;
}

function materialsOf(o: THREE.Object3D): THREE.Material[] {
  const mat = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
  if (!mat) return [];
  return Array.isArray(mat) ? mat : [mat];
}

/**
 * userData key on a warmSet drawable that play draws in ANOTHER scene, into a
 * render target (a UI viewport: the paperdoll, the examine portrait). Its
 * value is that scene and a target (WarmView); the warm compiles the drawable
 * there, so its program carries that scene's lights and no fog, and the
 * target's colour space. Without it: the world scene, the canvas.
 */
export const WARM_VIEW_KEY = 'acWarmView';
export interface WarmView { scene: THREE.Scene; target: THREE.WebGLRenderTarget }

function warmViewOf(o: THREE.Object3D): WarmView | null {
  return (o.userData?.[WARM_VIEW_KEY] as WarmView | undefined) ?? null;
}

/** `items` split by where play draws them: null = the world scene. */
function byWarmView(items: readonly THREE.Object3D[]): Map<WarmView | null, THREE.Object3D[]> {
  const out = new Map<WarmView | null, THREE.Object3D[]>();
  for (const o of items) {
    const view = warmViewOf(o);
    let list = out.get(view);
    if (!list) { list = []; out.set(view, list); }
    list.push(o);
  }
  return out;
}

/**
 * What three.js keys a program on from the OBJECT (not its material), for
 * the play-time upload draw's one override material: instancing (and its
 * colours / morphs), batching, skinning, morph targets, and the geometry's
 * normal / uv1-3 attributes (WebGLPrograms.getParameters: vertexNormals,
 * vertexUv1s..3s). Objects of one kind share that draw's program.
 *
 * PERF.prewarm-lightless-variants — the attributes were missing: a portal
 * punch (position only) took a second `Basic:o` program the warm never
 * compiled (production 2026-12-14: `Basic:o+n` after the cover in 3 of 9
 * first minutes).
 */
export function uploadKind(o: THREE.Object3D): string {
  const x = o as THREE.Object3D & {
    isInstancedMesh?: boolean; instanceColor?: unknown; morphTexture?: unknown;
    isBatchedMesh?: boolean; _colorsTexture?: unknown; isSkinnedMesh?: boolean; isPoints?: boolean;
    geometry?: THREE.BufferGeometry;
  };
  const g = x.geometry;
  const morph = g?.morphAttributes ?? {};
  return [
    x.isInstancedMesh ? 'i' : '', x.isInstancedMesh && x.instanceColor ? 'c' : '', x.isInstancedMesh && x.morphTexture ? 'm' : '',
    x.isBatchedMesh ? 'b' : '', x.isBatchedMesh && x._colorsTexture ? 'bc' : '', x.isSkinnedMesh ? 's' : '',
    morph.position ? `mp${morph.position.length}` : '', morph.normal ? 'mn' : '', morph.color ? 'mc' : '',
    x.isPoints && g?.attributes.uv ? 'pu' : '',
    g && !g.attributes.normal ? 'nn' : '', g?.attributes.uv1 ? 'u1' : '', g?.attributes.uv2 ? 'u2' : '', g?.attributes.uv3 ? 'u3' : '',
  ].join('.');
}

/**
 * The object-side parts of three.js's program key for a play-time compile (WebGLPrograms.getParameters): the
 * object kind (uploadKind: instancing, batching, skinning, morphs) and the geometry attributes a program keys on
 * (4-component vertex colours, tangents, extra UV sets), plus receiveShadow. The scene's side (light counts, fog)
 * is pinned by DatLightBudget's fixed light total; the material's side is the material itself and its version.
 */
function playKey(o: THREE.Object3D): string {
  const a = (o as THREE.Mesh).geometry?.attributes;
  return `${uploadKind(o)}:${a?.color?.itemSize ?? 0}${a?.tangent ? 't' : ''}${a?.uv1 ? '1' : ''}${a?.uv2 ? '2' : ''}${a?.uv3 ? '3' : ''}${o.receiveShadow ? 'r' : ''}`;
}

/** The drawables under `o` that have no drawable above them (the renderer reaches the rest through them). */
function collectTopDrawables(o: THREE.Object3D, out: THREE.Object3D[]): void {
  if (isDrawable(o)) { out.push(o); return; }
  for (const c of o.children) collectTopDrawables(c, out);
}

/** True while `o` still hangs under `root` (a subtree unloaded meanwhile is skipped, never recompiled). */
function attachedTo(o: THREE.Object3D, root: THREE.Object3D): boolean {
  for (let p: THREE.Object3D | null = o; p; p = p.parent) if (p === root) return true;
  return false;
}

/**
 * One sliced warm: a snapshot of a subtree's textures and drawable objects,
 * worked through a frame at a time by step(). With `texturesOnly` (the driver
 * has KHR_parallel_shader_compile, so compileAsync takes the programs) the
 * objects are not queued.
 */
export class SlicedWarmJob {
  private readonly textures: THREE.Texture[] = [];
  private readonly objects: THREE.Object3D[] = [];
  private texIdx = 0;
  private objIdx = 0;
  /** Everything ever queued, so refresh() adds only what arrived since. */
  private readonly queuedObjects = new WeakSet<THREE.Object3D>();
  private readonly queuedTextures = new WeakSet<THREE.Texture>();
  /** Objects queued since the last takeNewObjects. */
  private newObjects: THREE.Object3D[] = [];
  /** One object of each uploadKind seen, not yet handed out (takeNewKinds). */
  private newKinds = new Map<string, THREE.Object3D>();
  private readonly kindsSeen = new Set<string>();
  /** Materials this job has compiled: a batch holds at most one material not in here. */
  private readonly seen = new WeakSet<THREE.Material>();
  private readonly root = new WarmBatchRoot();

  constructor(
    subtree: THREE.Object3D,
    /** The scene whose lights key the programs, and that each object must still hang under. */
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.Camera,
    /** Every material any job compiled (RendererWarmup.compiledMaterial, for CompileTrace). */
    private readonly everCompiled: WeakSet<THREE.Material> | null = null,
    private readonly texturesOnly = false,
  ) {
    // compileAsync has just taken everything the first snapshot holds.
    if (texturesOnly) subtree.traverse(o => { for (const m of materialsOf(o)) everCompiled?.add(m); });
    this.refresh(subtree);
  }

  /**
   * Queue what `subtree` holds that this job has not queued yet (content
   * that streamed in since): the cover warm keeps one job across an arrival
   * instead of finishing a stale snapshot first. Returns how much was added.
   */
  refresh(subtree: THREE.Object3D): number {
    const textures = new Set<THREE.Texture>();
    let added = 0;
    subtree.traverse(obj => {
      if (!isDrawable(obj) || this.queuedObjects.has(obj)) return;
      this.queuedObjects.add(obj);
      if (!this.texturesOnly) {
        this.objects.push(obj);
        added++;
        this.newObjects.push(obj);
        const kind = uploadKind(obj);
        if (!this.kindsSeen.has(kind)) { this.kindsSeen.add(kind); this.newKinds.set(kind, obj); }
      }
      for (const m of materialsOf(obj)) collectMaterialTextures(m, textures);
    });
    for (const t of textures) {
      // A texture with no image data yet (async DAT decode pending) is left to its first real draw.
      if (t.image == null || this.queuedTextures.has(t)) continue;
      this.queuedTextures.add(t);
      disposedWhileQueued.delete(t);
      t.addEventListener('dispose', noteDisposed);
      this.textures.push(t);
      added++;
    }
    return added;
  }

  get done(): boolean { return this.texIdx >= this.textures.length && this.objIdx >= this.objects.length; }

  /** The object kinds (uploadKind) first seen since the last call, one object each. */
  takeNewObjects(): THREE.Object3D[] {
    const out = this.newObjects;
    this.newObjects = [];
    return out;
  }

  takeNewKinds(): Map<string, THREE.Object3D> {
    const out = this.newKinds;
    this.newKinds = new Map();
    return out;
  }

  /**
   * Work until `budgetMs` of `clock` has passed, and always at least one
   * unit: texture uploads, then compile batches. Uploads also stop before the
   * texture that would pass `budgetBytes` (one always goes, whatever its
   * size); one three.js already holds, or disposed since, is passed over free. `linked` holds every program
   * whose link has been waited for; each new one is waited for (getUniforms)
   * right after its batch. Returns the programs linked in this step.
   */
  step(r: WarmupRenderer, clock: () => number, budgetMs: number, linked: WeakSet<WarmupProgram>,
    stats: { texturesInitialized: number; slicedBatches: number }, budgetBytes = Infinity): number {
    const start = clock();
    let linkedNow = 0;
    let bytes = 0;
    let first = true;
    while (!this.done && (first || clock() - start < budgetMs)) {
      if (this.texIdx < this.textures.length) {
        const t = this.textures[this.texIdx];
        if (t.image == null || disposedWhileQueued.has(t) || !needsUpload(r, t)) { this.texIdx++; continue; }
        bytes += textureUploadBytes(t);
        if (!first && bytes > budgetBytes) break;
        first = false;
        this.texIdx++;
        r.initTexture(t);
        stats.texturesInitialized++;
        continue;
      }
      first = false;
      const batch = this.nextBatch();
      if (batch.length === 0) continue;
      this.root.items = batch;
      try {
        r.compile(this.root, this.camera, this.scene);
      } finally {
        this.root.items = [];
      }
      stats.slicedBatches++;
      for (const p of r.info.programs ?? []) {
        if (linked.has(p)) continue;
        linked.add(p);
        p.getUniforms(); // waits for this program's link now, in this frame
        linkedNow++;
      }
    }
    return linkedNow;
  }

  /** The next objects, up to (not including) the second material this job has not compiled. */
  private nextBatch(): THREE.Object3D[] {
    const batch: THREE.Object3D[] = [];
    let unseen = 0;
    while (this.objIdx < this.objects.length && batch.length < WARM_SLICE_MAX_OBJECTS) {
      const o = this.objects[this.objIdx];
      const mats = materialsOf(o);
      let fresh = 0;
      for (const m of mats) if (!this.seen.has(m)) fresh++;
      if (fresh > 0 && unseen > 0) break;
      this.objIdx++;
      if (!attachedTo(o, this.scene)) continue;
      unseen += fresh;
      for (const m of mats) { this.seen.add(m); this.everCompiled?.add(m); }
      batch.push(o);
    }
    return batch;
  }
}

export class RendererWarmup {
  private phase: WarmPhase = 'idle';
  /** contentVersion the last completed (or running) cover-time warm saw. */
  private warmedVersion: number | null = null;
  private dirty = true;
  private lastVersion = NaN;
  private lastVersionChangeMs = 0;
  private coverSinceMs: number | null = null;
  /** A warm has started under the current cover. */
  private warmedThisCover = false;
  private sweepIndex = 0;
  /** Bumped when the cover drops, so a compile finishing later doesn't start a sweep. */
  private generation = 0;
  private readonly warmCamera = new THREE.PerspectiveCamera();
  private readonly savedScissor = new THREE.Vector4();
  private readonly pendingAdded: THREE.Object3D[] = [];
  /** Counters for tests / the acDebug surface. */
  readonly stats = {
    coverWarms: 0, sweepRenders: 0, texturesInitialized: 0, playCompiles: 0, playUploadRenders: 0, precompiles: 0,
    /** SlicedWarmJob steps run (with the extension: texture uploads only), their compile batches, programs linked, longest step (ms). */
    sliceSteps: 0, slicedBatches: 0, slicedLinks: 0, sliceMaxStepMs: 0, sliceRefreshes: 0, uploadKindsLinked: 0, variantsCompiled: 0,
    /** warmSet drawables handed to a compile (both paths; a later cover's repeat counts again). */
    warmSetCompiled: 0,
    /** Play-time drawables left out of the compile (already compiled for their key); frames that left subtrees for the next (the per-frame cap). */
    playSkipped: 0, playDeferredFrames: 0,
  };
  /** The running cover warm's job: all of it without KHR_parallel_shader_compile, its texture uploads with it. */
  private coverJob: SlicedWarmJob | null = null;
  /** With the extension: the cover compile's links are ready; textures that arrived since its start are queued. */
  private linksReady = false;
  private toppedUp = false;
  /** Diagnostics (warmState): the clock at the last cover warm's start; the phase a lost context interrupted. */
  private coverWarmAt: number | null = null;
  private phaseAtLoss: WarmPhase | null = null;
  /** The content version the sliced cover warm last swept (null: not yet, or an arrival asked for another). */
  private sweptVersion: number | null = null;
  private lastSweepMs = 0;
  /** uploadKinds whose play-time upload program is linked; the ones a cover job found that still need it. */
  private readonly uploadKindsLinked = new Set<string>();
  /**
   * Work a caught-up cover job still owes, one compile each: the play-time
   * upload draw's program per object kind, and the variants
   * (RendererWarmupOptions.variantFor) of the materials it compiled.
   */
  private readonly pendingExtras: Array<
    { upload: THREE.Object3D; detached?: boolean }
    | { object: THREE.Object3D; material: THREE.Material; variant: THREE.Material }
    | { warm: readonly THREE.Object3D[] }> = [];
  /** The sliced cover job's warmSet units are queued (once per cover). */
  private warmSetQueued = false;
  /** warmSet drawables a sliced warm has compiled once (a later cover re-checks them all in one compile). */
  private readonly warmSetLinked = new WeakSet<THREE.Object3D>();
  private readonly variantQueued = new WeakSet<THREE.Material>();
  private readonly uploadBatch = new WarmBatchRoot();
  private readonly playBatch = new WarmBatchRoot();
  /**
   * What the play-time compile already compiled: per material, the object-side parts of three.js's program key
   * (playKey). A drawable whose every material holds its key is left out of the next compile set.
   */
  private readonly playCompiled = new WeakMap<THREE.Material, Set<string>>();

  /** True when some material of `o` has not been play-compiled for this object's key yet. */
  private needsPlayCompile(o: THREE.Object3D): boolean {
    const key = playKey(o);
    for (const m of materialsOf(o)) {
      const keys = this.playCompiled.get(m);
      if (!keys || !keys.has(`${key}|${m.version}`)) return true;
    }
    return false;
  }

  private notePlayCompiled(o: THREE.Object3D): void {
    const key = playKey(o);
    for (const m of materialsOf(o)) {
      let keys = this.playCompiled.get(m);
      if (!keys) { keys = new Set(); this.playCompiled.set(m, keys); }
      keys.add(`${key}|${m.version}`);
    }
  }
  /** Materials a warm compiled (any path): CompileTrace tells late arrivals from changed keys with it. */
  private readonly everCompiled = new WeakSet<THREE.Material>();

  /** Whether a warm (cover, precompile) ever compiled `material`. */
  compiledMaterial(material: unknown): boolean {
    return !!material && typeof material === 'object' && this.everCompiled.has(material as THREE.Material);
  }
  /** The running sliced precompile (no KHR_parallel_shader_compile); pendingPrecompile holds the ones after it. */
  private precompileJob: SlicedWarmJob | null = null;
  /** Programs whose link a sliced warm has waited for. */
  private readonly linked = new WeakSet<WarmupProgram>();
  private readonly clock: () => number;
  /** Subtrees to compile on the next uncovered frame (precompile). */
  private readonly pendingPrecompile: THREE.Object3D[] = [];
  /**
   * Geometry pre-upload for subtrees streamed in during play: a proxy root
   * that LISTS them (never adopts them — their parent / matrixWorld are
   * untouched: matrixWorldAutoUpdate is off so render() doesn't recompute
   * them) drawn with one unlit override material, so no lit program variant
   * is compiled for it, through a camera whose frustum holds the whole ring.
   */
  private readonly uploadRoot = new THREE.Scene();
  private readonly uploadCamera = new THREE.OrthographicCamera(-UPLOAD_HALF_EXTENT, UPLOAD_HALF_EXTENT,
    UPLOAD_HALF_EXTENT, -UPLOAD_HALF_EXTENT, -UPLOAD_HALF_EXTENT, UPLOAD_HALF_EXTENT);
  private readonly uploadMaterial = new THREE.MeshBasicMaterial();

  constructor(
    private readonly renderer: WarmupRenderer,
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.PerspectiveCamera,
    private readonly opts: RendererWarmupOptions,
  ) {
    this.uploadRoot.matrixWorldAutoUpdate = false;
    this.uploadRoot.overrideMaterial = this.uploadMaterial;
    this.clock = opts.clock ?? (() => performance.now());
  }

  /** The driver links programs off the main thread (KHR_parallel_shader_compile), so compileAsync never blocks. */
  private get parallelCompile(): boolean {
    return this.renderer.extensions.has(PARALLEL_COMPILE_EXT);
  }

  /**
   * Login / teleport arrival: warm again under this cover even if no content
   * changed. The arrival gets its own MAX_WAIT_MS: landblocks that keep
   * streaming in never go QUIET_MS quiet, and a cover that had warmed once
   * already (the login gate's, before the world was built) then left every
   * world program to the tunnel fade-out's first world draw.
   */
  requestWarm(): void {
    this.dirty = true;
    this.warmedThisCover = false;
    this.coverSinceMs = null;
  }

  /** A subtree was added to the scene (landblock streaming): compile it during play if that is free. */
  noteAdded(object: THREE.Object3D): void {
    this.pendingAdded.push(object);
  }

  /**
   * Compile a subtree's programs on the next uncovered frame (idle screens:
   * character select), so no later cover-time warm has to. Unlike
   * noteAdded this runs without KHR_parallel_shader_compile too (sliced, a
   * frame at a time): a link paid while the player idles at character select
   * beats one paid inside the login gate. Under a cover the queue waits; the full warm compiles the
   * scene anyway.
   */
  precompile(object: THREE.Object3D): void {
    if (!this.pendingPrecompile.includes(object)) this.pendingPrecompile.push(object);
  }

  /** True while a cover-time warm is compiling or sweeping. */
  get busy(): boolean { return this.phase !== 'idle'; }

  /** True while a sliced cover warm (no KHR_parallel_shader_compile) still has programs to compile. */
  get slicing(): boolean { return this.phase === 'slicing'; }

  /** The warm's phase, for diagnostics (CompileTrace). */
  get phaseName(): string { return this.phase; }

  /**
   * OBS.gtx960-context-lost — for a context loss's telemetry: the warm's phase (the one the loss interrupted, when a
   * frame ran before the loss event) and ms since the last cover warm started (null: none on this page).
   */
  get lossState(): { phase: WarmPhase; sinceStartMs: number | null } {
    return { phase: this.phaseAtLoss ?? this.phase, sinceStartMs: this.coverWarmAt === null ? null : this.clock() - this.coverWarmAt };
  }

  /** Call once per frame, before the regular scene render. */
  tick(nowMs: number): void {
    if (this.opts.isContextLost?.()) {
      // Nothing to compile or upload into; what streamed in meanwhile is drawn (and linked) after a restore.
      this.pendingAdded.length = 0;
      this.phaseAtLoss ??= this.phase;
      if (this.phase !== 'idle') { this.phase = 'idle'; this.generation++; }
      this.coverJob = null;
      this.dirty = true;
      return;
    }
    this.phaseAtLoss = null;
    const version = this.opts.contentVersion();
    if (version !== this.lastVersion) {
      this.lastVersion = version;
      this.lastVersionChangeMs = nowMs;
    }

    if (!this.opts.isCovered()) {
      // Visible gameplay: abandon any cover-time work immediately — never
      // render an extra pass or upload synchronously while the world shows.
      if (this.phase !== 'idle') {
        this.phase = 'idle';
        this.generation++;
        this.dirty = true; // finish it under the next cover
      }
      this.coverJob = null;
      this.coverSinceMs = null;
      this.warmedThisCover = false;
      this.runPrecompiles();
      this.warmAddedDuringPlay();
      return;
    }

    // Under the cover a full warm subsumes per-subtree compiles: each cover warm drops the subtrees noted before
    // it starts (it compiles the whole scene as it stands). Ones noted after its start stay queued for the first
    // uncovered frame: content streamed in during a cover's last moments (under QUIET_MS, after the cover's warm
    // had run) was dropped here on every covered frame, and neither warm compiled it.
    this.precompileJob = null;
    if (this.coverSinceMs === null) this.coverSinceMs = nowMs;

    if (this.phase === 'sweeping') {
      this.renderSweepPass();
      return;
    }
    if (!this.parallelCompile) {
      this.tickSlicedCover(nowMs, version);
      return;
    }
    if (this.phase !== 'idle') {
      this.stepCoverWarm();
      return;
    }

    const changed = this.dirty || version !== this.warmedVersion;
    if (!changed) return;
    const quiet = nowMs - this.lastVersionChangeMs >= QUIET_MS;
    const waitedOut = !this.warmedThisCover && nowMs - this.coverSinceMs >= MAX_WAIT_MS;
    if (!quiet && !waitedOut) return;
    this.startCoverWarm(version);
  }

  private startCoverWarm(version: number): void {
    this.dirty = false;
    this.warmedThisCover = true;
    this.warmedVersion = version;
    this.stats.coverWarms++;
    this.coverWarmAt = this.clock();
    const gen = ++this.generation;
    this.pendingAdded.length = 0; // compileAsync(scene) below takes them

    // 1. Programs — compiled against the canvas (render target null), since
    // the program cache key depends on the target's colour space / tone mapping.
    // Started first: the links run off the main thread while the textures go up.
    const prevTarget = this.renderer.getRenderTarget();
    this.renderer.setRenderTarget(null);
    let compiled: Promise<unknown>;
    try {
      compiled = this.renderer.compileAsync(this.scene, this.camera);
    } finally {
      this.renderer.setRenderTarget(prevTarget);
    }
    // The programs no scene holds yet (warmSet): started beside the scene's, never waited for.
    this.compileWarmSetAsync();
    this.linksReady = false;
    this.toppedUp = false;
    const ready = () => { if (gen === this.generation) this.linksReady = true; };
    compiled.then(ready, ready);

    // 2. Textures — uploaded now rather than on first draw, a bounded amount a frame.
    this.coverJob = new SlicedWarmJob(this.scene, this.scene, this.camera, this.everCompiled, true);
    this.runSlice(this.coverJob, WARM_UPLOAD_BYTES);
    this.phase = this.coverJob.done ? 'compiling' : 'uploading';
  }

  /** One covered frame of a parallel-compile warm between its start and its sweep. */
  private stepCoverWarm(): void {
    const job = this.coverJob!;
    if (job.done && this.linksReady) {
      // What streamed in since the start would upload inside the sweep's draws, all at once: queued too. Once, so a
      // world that never stops streaming still gets its sweep; the next warm takes the rest.
      if (!this.toppedUp && this.opts.contentVersion() !== this.warmedVersion) {
        this.toppedUp = true;
        job.refresh(this.scene);
      }
      if (job.done) {
        this.coverJob = null;
        this.phase = 'sweeping';
        this.sweepIndex = 0;
        this.renderSweepPass();
        return;
      }
    }
    if (!job.done) this.runSlice(job, WARM_UPLOAD_BYTES);
    this.phase = job.done ? 'compiling' : 'uploading';
  }

  /**
   * PERF.cellobject-prewarm — the warmSet under a KHR cover warm: one
   * compileAsync of the set against the scene (its lights, its fog; a
   * viewport drawable against its own scene and target), and one of the
   * play-time upload draw's override program per upload kind in the scene and
   * the set (a plain mesh, an instanced one, one without normals), each kind
   * once per page. Programs are created at once and
   * linked off the main thread; nothing waits for them, so the cover is no
   * longer for it. A set already compiled for this scene state costs the key
   * checks and the compile's one walk for the scene's lights.
   */
  private compileWarmSetAsync(): void {
    const items = this.opts.warmSet?.() ?? [];
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    try {
      // Each drawable where play draws it: the world scene on the canvas, or its viewport's scene and target (WARM_VIEW_KEY).
      for (const [view, group] of byWarmView(items)) {
        r.setRenderTarget(view ? view.target : null);
        this.playBatch.items = group;
        try {
          r.compileAsync(this.playBatch, this.camera, view ? view.scene : this.scene).catch(() => { /* warm is best-effort */ });
        } finally {
          this.playBatch.items = [];
        }
      }
      this.stats.warmSetCompiled += items.length;
      // One object per upload kind, drawn as the upload pass draws it: the
      // override material, no lights, no fog. The scene's own kinds (as the
      // sliced warm always took them), then the set's; a kind compiled under
      // an earlier cover is skipped.
      const reps = new Map<string, THREE.Mesh>();
      const take = (o: THREE.Object3D): void => {
        const kind = uploadKind(o);
        if (!this.uploadKindsLinked.has(kind) && !reps.has(kind)) reps.set(kind, o as THREE.Mesh);
      };
      this.scene.traverse(o => { if (isDrawable(o)) take(o); });
      for (const o of items) if (!warmViewOf(o)) take(o);
      if (reps.size === 0) return;
      const saved = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
      this.uploadRoot.children = [];
      r.setRenderTarget(null);
      try {
        for (const [kind, m] of reps) { this.uploadKindsLinked.add(kind); saved.set(m, m.material); m.material = this.uploadMaterial; }
        this.uploadBatch.items = [...reps.values()];
        r.compileAsync(this.uploadBatch, this.uploadCamera, this.uploadRoot).catch(() => { /* warm is best-effort */ });
        this.stats.uploadKindsLinked += reps.size;
      } finally {
        this.uploadBatch.items = [];
        for (const [m, material] of saved) m.material = material;
      }
    } finally {
      r.setRenderTarget(prevTarget);
    }
  }

  /**
   * The cover warm without KHR_parallel_shader_compile: one SlicedWarmJob per
   * cover, started on the first covered frame (no QUIET_MS / MAX_WAIT_MS
   * wait: the work is incremental, so starting early costs nothing and
   * waiting only pushed the links past the tunnel). Content that arrives
   * while it runs (the arrival's landblocks, requestWarm) is taken into the
   * same job once it has caught up, so only new objects are compiled. The 1x1
   * sweep (geometry upload) runs once the job is caught up and the content
   * has gone QUIET_MS quiet, or MAX_WAIT_MS after the last sweep.
   *
   * Live Firefox A/B, 2026-10-22 (150 ms per link injected): the first sliced
   * warm started up to MAX_WAIT_MS after the arrival and still had programs
   * left at the tunnel's 5 s cap; the fade-out's first world draw linked
   * them all, a 3.3 s frame. `slicing` (the tunnel's hold) is true while a
   * backlog remains.
   */
  private tickSlicedCover(nowMs: number, version: number): void {
    if (!this.coverJob) {
      if (!this.dirty && version === this.warmedVersion) return;
      this.dirty = false;
      this.warmedThisCover = true;
      this.warmedVersion = version;
      this.sweptVersion = null;
      this.lastSweepMs = nowMs;
      this.stats.coverWarms++;
      this.coverWarmAt = this.clock();
      this.generation++;
      this.pendingAdded.length = 0; // the job's snapshot holds them
      this.coverJob = new SlicedWarmJob(this.scene, this.scene, this.camera, this.everCompiled);
      this.warmSetQueued = false;
    }
    const job = this.coverJob;
    this.absorbNewContent(job);
    const ranJob = !job.done;
    if (ranJob) this.runSlice(job);
    this.absorbNewContent(job);
    if (!job.done) {
      this.phase = 'slicing';
      return;
    }
    for (const [kind, rep] of job.takeNewKinds()) if (!this.uploadKindsLinked.has(kind)) this.pendingExtras.push({ upload: rep });
    this.queueVariants(job.takeNewObjects());
    if (!this.warmSetQueued) {
      this.warmSetQueued = true;
      this.queueWarmSet();
    }
    if (this.pendingExtras.length > 0) {
      if (!ranJob) this.stepExtras();
      if (this.pendingExtras.length > 0) {
        this.phase = 'slicing';
        return;
      }
    }
    this.phase = 'idle';
    const unswept = this.sweptVersion !== this.warmedVersion;
    const quiet = nowMs - this.lastVersionChangeMs >= QUIET_MS;
    if (unswept && (quiet || nowMs - this.lastSweepMs >= MAX_WAIT_MS)) {
      this.sweptVersion = this.warmedVersion;
      this.lastSweepMs = nowMs;
      this.phase = 'sweeping';
      this.sweepIndex = 0;
    }
  }

  /**
   * The work a caught-up cover job still owes, linked a frame at a time:
   *  - the play-time upload draw's programs (warmAddedDuringPlay: the
   *    override MeshBasicMaterial, no lights, no fog), one per object kind;
   *  - each variantFor material on its object (a server object's faded copy:
   *    the three Lambert programs the live Firefox A/B of 91941a857 linked in
   *    one 673 ms frame right after the tunnel, to be confirmed by
   *    CompileTrace's details);
   *  - the warmSet (PERF.cellobject-prewarm), last: each drawable its own
   *    unit the first time (one link a frame), all in one unit under a later
   *    cover (their programs exist; a changed scene state relinks them there),
   *    and the upload draw's program for each object kind it holds.
   */
  private stepExtras(): void {
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const start = this.clock();
    let first = true;
    try {
      r.setRenderTarget(null);
      this.uploadRoot.children = [];
      while (this.pendingExtras.length > 0 && (first || this.clock() - start < WARM_SLICE_BUDGET_MS)) {
        first = false;
        const unit = this.pendingExtras.shift()!;
        if ('warm' in unit) {
          // Never in the scene, drawn by nothing: compiled as they are, against the scene's lights and fog
          // (a viewport drawable: against its own scene, into its target; WARM_VIEW_KEY).
          for (const [view, group] of byWarmView(unit.warm)) {
            r.setRenderTarget(view ? view.target : null);
            this.uploadBatch.items = group;
            try {
              r.compile(this.uploadBatch, this.camera, view ? view.scene : this.scene);
            } finally {
              this.uploadBatch.items = [];
            }
          }
          r.setRenderTarget(null);
          for (const o of unit.warm) this.warmSetLinked.add(o);
          this.stats.warmSetCompiled += unit.warm.length;
          this.linkNewPrograms();
          continue;
        }
        const target = 'upload' in unit ? unit.upload : unit.object;
        // Another object of its kind comes with the next refresh (a warmSet drawable is never attached).
        if (!('upload' in unit && unit.detached) && !attachedTo(target, this.scene)) continue;
        const m = target as THREE.Mesh;
        const material = m.material;
        if ('upload' in unit) {
          const kind = uploadKind(target);
          if (this.uploadKindsLinked.has(kind)) continue;
          this.uploadKindsLinked.add(kind);
          m.material = this.uploadMaterial;
        } else {
          // The object as it draws mid-fade: the one surface swapped for its faded copy.
          m.material = Array.isArray(material)
            ? material.map(x => (x === unit.material ? unit.variant : x))
            : unit.variant;
        }
        this.uploadBatch.items = [target];
        try {
          if ('upload' in unit) r.compile(this.uploadBatch, this.uploadCamera, this.uploadRoot);
          else r.compile(this.uploadBatch, this.camera, this.scene);
        } finally {
          this.uploadBatch.items = [];
          m.material = material;
        }
        if ('upload' in unit) this.stats.uploadKindsLinked++;
        else this.stats.variantsCompiled++;
        this.linkNewPrograms();
      }
    } finally {
      r.setRenderTarget(prevTarget);
    }
  }

  /** Wait for every program a sliced warm has not waited for yet (getUniforms), in this frame. */
  private linkNewPrograms(): void {
    for (const p of this.renderer.info.programs ?? []) {
      if (this.linked.has(p)) continue;
      this.linked.add(p);
      p.getUniforms();
      this.stats.slicedLinks++;
    }
  }

  /** The warmSet as units of the sliced cover warm (stepExtras), after everything the scene itself needs. */
  private queueWarmSet(): void {
    const items = this.opts.warmSet?.() ?? [];
    if (items.length === 0) return;
    // Units a cover that lifted early left behind are queued afresh below.
    for (let i = this.pendingExtras.length - 1; i >= 0; i--) {
      const u = this.pendingExtras[i];
      if ('warm' in u || ('upload' in u && u.detached)) this.pendingExtras.splice(i, 1);
    }
    const again: THREE.Object3D[] = [];
    for (const o of items) {
      if (this.warmSetLinked.has(o)) again.push(o);
      else this.pendingExtras.push({ warm: [o] });
      if (warmViewOf(o)) continue; // a viewport drawable is never in the upload draw
      const kind = uploadKind(o);
      if (!this.uploadKindsLinked.has(kind) && !this.pendingExtras.some(u => 'upload' in u && uploadKind(u.upload) === kind)) {
        this.pendingExtras.push({ upload: o, detached: true });
      }
    }
    if (again.length > 0) this.pendingExtras.push({ warm: again });
  }

  /**
   * The materials an object will draw with later in the same world
   * (RendererWarmupOptions.variantFor: a server object's faded copy), queued
   * once per base material.
   */
  private queueVariants(objects: readonly THREE.Object3D[]): void {
    const variantFor = this.opts.variantFor;
    if (!variantFor) return;
    for (const o of objects) {
      for (const material of materialsOf(o)) {
        if (this.variantQueued.has(material)) continue;
        this.variantQueued.add(material);
        let variant: THREE.Material | null = null;
        try { variant = variantFor(o, material); } catch { variant = null; }
        if (variant) this.pendingExtras.push({ object: o, material, variant });
      }
    }
  }

  /** A caught-up cover job takes in whatever arrived since it last looked (only the new objects compile). */
  private absorbNewContent(job: SlicedWarmJob): void {
    if (!job.done) return;
    const v = this.opts.contentVersion();
    if (v === this.warmedVersion && !this.dirty) return;
    if (this.dirty) this.sweptVersion = null; // an arrival (requestWarm): sweep again from the new spot
    this.warmedVersion = v;
    this.dirty = false;
    this.stats.sliceRefreshes++;
    this.pendingAdded.length = 0; // the refresh queues them
    job.refresh(this.scene);
  }

  /**
   * One budgeted step of a sliced job. Without the extension the clock is the only budget, as it always was
   * (`budgetBytes` Infinity): `slicing` holds the tunnel there, so a byte cap would lengthen it. Compiled for the
   * canvas (render target null) as compileAsync is.
   */
  private runSlice(job: SlicedWarmJob, budgetBytes = Infinity): void {
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const t0 = this.clock();
    try {
      r.setRenderTarget(null);
      this.stats.slicedLinks += job.step(r, this.clock, WARM_SLICE_BUDGET_MS, this.linked, this.stats, budgetBytes);
    } finally {
      r.setRenderTarget(prevTarget);
    }
    this.stats.sliceSteps++;
    this.stats.sliceMaxStepMs = Math.max(this.stats.sliceMaxStepMs, this.clock() - t0);
  }

  /** 3. One scissored render per frame at the next warm heading. */
  private renderSweepPass(): void {
    const total = WARM_HEADINGS + 1;
    if (this.sweepIndex >= total) {
      this.phase = 'idle';
      return;
    }
    const i = this.sweepIndex++;
    const cam = this.warmCamera;
    cam.fov = WARM_V_FOV_DEG;
    cam.aspect = WARM_ASPECT;
    cam.near = this.camera.near;
    cam.far = this.camera.far;
    cam.layers.mask = this.camera.layers.mask;
    this.camera.getWorldPosition(cam.position);
    if (i < WARM_HEADINGS) cam.rotation.set(0, (i / WARM_HEADINGS) * Math.PI * 2, 0, 'YXZ');
    else cam.rotation.set(WARM_DOWN_PITCH, 0, 0, 'YXZ');
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld(true);

    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevScissorTest = r.getScissorTest();
    r.getScissor(this.savedScissor);
    try {
      r.setRenderTarget(null);
      r.setScissorTest(true);
      r.setScissor(0, 0, 1, 1);
      r.render(this.scene, cam);
      this.stats.sweepRenders++;
    } finally {
      r.setScissor(this.savedScissor.x, this.savedScissor.y, this.savedScissor.z, this.savedScissor.w);
      r.setScissorTest(prevScissorTest);
      r.setRenderTarget(prevTarget);
    }
    if (this.sweepIndex >= total) this.phase = 'idle';
  }

  /**
   * The precompile queue: each subtree still in the scene uploads its
   * textures and compileAsyncs its programs (targetScene = scene: its lights).
   */
  private runPrecompiles(): void {
    if (!this.parallelCompile) {
      // No KHR_parallel_shader_compile: compileAsync would leave every link to
      // the next draw at once, so each queued subtree runs as a sliced job.
      while (!this.precompileJob) {
        const next = this.pendingPrecompile.shift();
        if (!next) return;
        if (!attachedTo(next, this.scene)) continue; // replaced before its turn (a day-group rebuild)
        this.stats.precompiles++;
        this.precompileJob = new SlicedWarmJob(next, this.scene, this.camera, this.everCompiled);
      }
      this.runSlice(this.precompileJob);
      if (this.precompileJob.done) this.precompileJob = null;
      return;
    }
    if (this.pendingPrecompile.length === 0) return;
    const queued = this.pendingPrecompile.splice(0).filter(o => o.parent !== null);
    if (queued.length === 0) return;
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    try {
      r.setRenderTarget(null); // the canvas's program variant, as the cover warm compiles it
      // One sun state: the sun light stays on in a sealed cell too
      // (SkyboxRenderer.setSealedInterior, VISUAL.sylsfear-tree-foliage), so
      // numDirLights never changes and the scene's own lights are the only
      // variant (the cell kinds compile the sun loop out by define).
      for (const obj of queued) {
        this.stats.precompiles++;
        // A sky's few textures, all at once: in play its day-group rebuild is drawn this same frame.
        new SlicedWarmJob(obj, this.scene, this.camera, this.everCompiled, true)
          .step(r, this.clock, Infinity, this.linked, this.stats);
        r.compileAsync(obj, this.camera, this.scene).catch(() => { /* warm is best-effort */ });
      }
    } finally {
      r.setRenderTarget(prevTarget);
    }
  }

  /**
   * Newly streamed subtrees during play: compileAsync their materials (only
   * with KHR_parallel_shader_compile — non-blocking), and upload their
   * geometry with one scissored 1×1 draw of just those subtrees (the upload
   * the first look at them would otherwise do all at once while turning).
   *
   * PERF.first-minute-warmup-phase (2026-12-02): the frame's subtrees compile
   * in ONE call, through playBatch (a WarmBatchRoot listing their drawables).
   * three.js's compile() walks the whole target scene for its lights on every
   * call, and one call per subtree (every building, cell mesh and scripted
   * object the landblock streamer adds) cost subtrees × scene nodes a frame:
   * production first minutes on integrated GPUs had a 36-268 ms 'warmup'
   * phase with no program compiled after the cover (tools/bench-warmup-play.ts:
   * 32 ms → 2.6 ms for 50 subtrees in a 15,000-node scene on an M-series
   * CPU). compile(subtree, camera, scene) also gathered the subtree's own
   * lights a second time (they hang in the scene already), so a block with a
   * DAT light compiled a program keyed on a light total no draw uses; the
   * batch root has no lights of its own.
   *
   * Follow-up (2026-12-03): server objects (ServerObjectManager.onMeshAdded)
   * and the instanced pools' family meshes (main.ts poolAdd) are noted too.
   * Bounded: at most WARM_PLAY_MAX_DRAWABLES drawables a frame (whole subtrees;
   * the rest wait for the next frame, the same set in the end). No duplicate
   * work: a drawable whose materials were all play-compiled for its object-side
   * key (playKey: kind, key-relevant geometry attributes, material.version) is
   * left out, so a creature type's shared surfaces or a pool family's capacity
   * swap compile once, and a frame with nothing new to compile makes no
   * compile call (no scene walk). An object drawn in the very frame it
   * arrives still waits for its links at that draw: the batch only starts them
   * together (KHR links them in parallel instead of one per draw).
   */
  private warmAddedDuringPlay(): void {
    if (this.pendingAdded.length === 0) return;
    // At most WARM_PLAY_MAX_DRAWABLES drawables a frame (always one subtree whole); the rest wait their turn.
    const added: THREE.Object3D[] = [];
    const items: THREE.Object3D[] = [];
    let drawableCount = 0;
    let taken = 0;
    for (; taken < this.pendingAdded.length; taken++) {
      const obj = this.pendingAdded[taken];
      if (obj.parent === null) continue; // removed again (a rebuild replaced it)
      let n = 0;
      obj.traverse(o => { if (isDrawable(o)) n++; });
      if (added.length > 0 && drawableCount + n > WARM_PLAY_MAX_DRAWABLES) break;
      drawableCount += n;
      added.push(obj);
      // Marked as it is taken, so a family shared within this frame's arrivals compiles once too.
      obj.traverse(o => { if (isDrawable(o) && this.needsPlayCompile(o)) { this.notePlayCompiled(o); items.push(o); } });
    }
    this.pendingAdded.splice(0, taken);
    if (this.pendingAdded.length > 0) this.stats.playDeferredFrames++;
    if (added.length === 0) return;
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevScissorTest = r.getScissorTest();
    r.getScissor(this.savedScissor);
    try {
      r.setRenderTarget(null);
      // Without the extension this stays a geometry upload: during visible
      // play a compile is a main-thread wait for its link, which the first
      // draw pays no later than a compile here would.
      if (this.parallelCompile) {
        this.stats.playCompiles += added.length;
        this.stats.playSkipped += drawableCount - items.length;
        // Every drawable already compiled for its key (a pool family's capacity swap, a creature rebuilt with its
        // cached surfaces): no compile call, so no scene walk.
        if (items.length > 0) {
          this.playBatch.items = items;
          try {
            r.compileAsync(this.playBatch, this.camera, this.scene).catch(() => { /* warm is best-effort */ });
          } finally {
            this.playBatch.items = [];
          }
        }
      }
      const cam = this.uploadCamera;
      this.camera.getWorldPosition(cam.position);
      cam.updateMatrixWorld(true);
      // The drawables only, flattened: a landblock's DAT point lights are not
      // gathered, so the override program never keys on how many of them the
      // subtree holds (one program per count, each a link, was the 2026-10-22
      // in-world 673 ms frame), and its programs are the ones
      // stepExtras linked under the cover.
      const drawables: THREE.Object3D[] = [];
      for (const o of added) collectTopDrawables(o, drawables);
      this.uploadRoot.children = drawables;
      r.setScissorTest(true);
      r.setScissor(0, 0, 1, 1);
      r.render(this.uploadRoot, cam);
      this.stats.playUploadRenders++;
    } finally {
      this.uploadRoot.children = [];
      r.setScissor(this.savedScissor.x, this.savedScissor.y, this.savedScissor.z, this.savedScissor.w);
      r.setScissorTest(prevScissorTest);
      r.setRenderTarget(prevTarget);
    }
  }
}
