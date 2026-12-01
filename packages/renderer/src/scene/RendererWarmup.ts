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
 *   1. renderer.initTexture for every texture any material in the scene
 *      references (covers degrade / LOD meshes that are not drawn yet);
 *   2. renderer.compileAsync(scene, camera) — every material's program, with
 *      KHR_parallel_shader_compile doing the links off the main thread where
 *      the driver has it;
 *   3. one tiny-scissor render per frame from the camera's own position at
 *      WARM_HEADINGS yaw headings (plus one looking down), with a wide warm
 *      frustum, so every mesh in the loaded ring gets its geometry uploaded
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
 * pinned point-light total every later frame keys on, and compiles each
 * subtree for both sun states (outdoors, and a sealed cell's sun-off).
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
 * Outside the cover (landblocks streaming in during play) each newly added
 * subtree gets compileAsync, only when KHR_parallel_shader_compile makes it
 * non-blocking, and one 1×1-scissor draw of just that subtree with an unlit
 * override material, which uploads its geometry at arrival, spread across
 * the streamer's budgeted frames, instead of all at once on the first turn
 * that reveals it. Textures are not pre-uploaded during play: that is a
 * synchronous upload either way.
 *
 * PERF.p1-warm-misses (KHR path): once the cover warm has started, covered
 * frames look for drawables the warm has not compiled - an object that
 * arrived after its traversal (a creature's CreateObject), or a new material
 * on an old one (setCellLighting's cellobject clone, a part's own copy) - and
 * compileAsync just those, even while the scene's own compileAsync is still
 * pending: the subtrees noteAdded reported every frame, the whole scene at
 * most every QUIET_MS and at most every CATCH_UP_SCAN_TICKS covered frames. The faded variants (variantFor) are compiled here too,
 * as the sliced path does, in batches; their textures upload under
 * WARM_SLICE_BUDGET_MS a frame (the tunnel draws from the same thread). Measured at a 4x CPU throttle (2026-11-30): the scene
 * compileAsync alone took ~1.4 s, every program created after it was a late
 * part_16 material (warmed false), and in one run the cover lifted before it
 * resolved, so no re-warm ran and the world's first draws compiled them.
 */
import * as THREE from 'three';
import { debugGlobalsEnabled } from '../utils/debugGlobals.js';
import { WarmupTimeline, WHY, SERVER_OBJECT_KEY, type TimelineRecord, type StepName } from './WarmupTimeline.js';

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
  /** three.js's live programs (renderer.info.programs); getUniforms() waits for a program's link and reads it. */
  readonly info: { programs: ReadonlyArray<WarmupProgram> | null };
  /** The WebGL context (three.js WebGLRenderer.getContext); absent in fakes. */
  getContext?(): { isContextLost?(): boolean } | null;
}

/** The part of a three.js WebGLProgram the sliced warm uses. */
export interface WarmupProgram {
  getUniforms(): unknown;
}

export interface RendererWarmupOptions {
  /** True while an opaque loading cover (portal space) hides the world canvas. */
  isCovered: () => boolean;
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
/** The most objects in one sliced-warm compile batch (the runs of already-compiled materials between new ones). */
export const WARM_SLICE_MAX_OBJECTS = 512;
/**
 * PERF.p1-warm-cost - covered frames between two whole-scene catch-up scans,
 * on top of QUIET_MS. At 60 fps QUIET_MS is 15 frames, so this binds only
 * below 32 fps: at a 4x CPU throttle every frame outlasts QUIET_MS and every
 * covered frame scanned (Arwic, 2026-11-30: ~15 ms of traverse + visit a
 * frame); one scan in 8 leaves ~2 ms a frame. noteAdded subtrees still
 * compile every frame.
 */
export const CATCH_UP_SCAN_TICKS = 8;
/**
 * PERF.p1-warm-cost - the scene children 'childadded' reported are walked at
 * most this often (ms), whole-scene scans included: every catch-up
 * compileAsync walks the whole scene for its lights, so one new child a frame
 * at 60 fps must not cost a compile a frame. Frames of 100 ms or longer still
 * find them the next frame. noteAdded subtrees are not held back.
 */
export const SCENE_ADDED_MERGE_MS = 100;

type Phase = 'idle' | 'compiling' | 'slicing' | 'sweeping';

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

/** The page is hidden (a background tab): timers are clamped there. False outside a browser. */
function documentHidden(): boolean {
  const d = (globalThis as { document?: { visibilityState?: string } }).document;
  return d !== undefined && d.visibilityState !== undefined && d.visibilityState !== 'visible';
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
 * What three.js keys a program on from the OBJECT (not its material), for
 * the play-time upload draw's one override material: instancing (and its
 * colours / morphs), batching, skinning and morph targets
 * (WebGLPrograms.getParameters). Objects of one kind share that draw's program.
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
  ].join('.');
}

/** A texture slot as three.js keys it: absent, or the uv channel it reads (and the video-decode flag). */
function slotKey(t: THREE.Texture | null | undefined): string {
  return t ? `${t.channel}${(t as THREE.Texture & { isVideoTexture?: boolean }).isVideoTexture ? 'v' : ''}` : '-';
}

/** A video texture's colour space (decodeVideoTexture / decodeVideoTextureEmissive); '-' for any other texture. */
function videoColorSpace(t: THREE.Texture | null | undefined): string {
  return t && (t as THREE.Texture & { isVideoTexture?: boolean }).isVideoTexture ? t.colorSpace : '-';
}

/**
 * PERF.p1-warm-cost - everything three.js 0.186 keys a Lambert / Basic
 * program on that can differ between two of our materials on two objects
 * (WebGLPrograms.getParameters and getProgramCacheKey): two materials with
 * the same signature fade with the same program, so one faded variant
 * compiles it for both. Over-keying only costs a redundant variant;
 * under-keying would leave a fade's program to its first visible draw, so
 * every material- and object-derived input is in it except the three the
 * fade itself overwrites (ObjectTranslucency applyFadeToMeshes: transparent
 * true, alphaTest 0, so `opaque` is false and the blending mode drops out of
 * the key): keying on them made every faded owned copy queue its variant
 * again. Scene-wide inputs (lights, fog type, environment, tone mapping,
 * colour space, render target) are the same for every object.
 */
export function programSignature(o: THREE.Object3D, material: THREE.Material): string {
  const m = material as THREE.MeshLambertMaterial & Partial<THREE.MeshBasicMaterial> & {
    alphaHash?: boolean; extensions?: { clipCullDistance?: boolean; multiDraw?: boolean };
  };
  const g = (o as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
  const a = g?.attributes ?? {};
  const color = a.color as THREE.BufferAttribute | undefined;
  return [
    m.type, m.precision, m.customProgramCacheKey(), JSON.stringify(m.defines ?? null),
    slotKey(m.map), slotKey(m.alphaMap), slotKey(m.lightMap), slotKey(m.aoMap), slotKey(m.specularMap),
    slotKey(m.emissiveMap), slotKey(m.envMap), m.envMap?.mapping ?? '-', (m.envMap?.image as { height?: number } | undefined)?.height ?? '-', m.combine,
    slotKey(m.bumpMap), slotKey(m.normalMap), m.normalMapType, m.normalMap?.format ?? '-', slotKey(m.displacementMap),
    videoColorSpace(m.map), videoColorSpace(m.emissiveMap), m.clippingPlanes?.length ?? 0, m.clipIntersection,
    !!m.alphaHash, m.alphaToCoverage, m.premultipliedAlpha,
    m.toneMapped, m.dithering, m.vertexColors, m.flatShading, m.wireframe, m.side, m.fog,
    !!m.extensions?.clipCullDistance, !!m.extensions?.multiDraw,
    uploadKind(o), !!a.position, !!a.normal, !!a.tangent, color ? color.itemSize : 0,
  ].join('|');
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
 * One sliced warm (no KHR_parallel_shader_compile): a snapshot of a subtree's
 * textures and drawable objects, worked through a frame at a time by step().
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
  ) {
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
      this.objects.push(obj);
      added++;
      this.newObjects.push(obj);
      const kind = uploadKind(obj);
      if (!this.kindsSeen.has(kind)) { this.kindsSeen.add(kind); this.newKinds.set(kind, obj); }
      for (const m of materialsOf(obj)) collectMaterialTextures(m, textures);
    });
    for (const t of textures) {
      // A texture with no image data yet (async DAT decode pending) is left to its first real draw.
      if (t.image == null || this.queuedTextures.has(t)) continue;
      this.queuedTextures.add(t);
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
   * unit: texture uploads, then compile batches. `linked` holds every program
   * whose link has been waited for; each new one is waited for (getUniforms)
   * right after its batch. Returns the programs linked in this step.
   */
  step(r: WarmupRenderer, clock: () => number, budgetMs: number, linked: WeakSet<WarmupProgram>,
    stats: { texturesInitialized: number; slicedBatches: number }): number {
    const start = clock();
    let linkedNow = 0;
    let first = true;
    while (!this.done && (first || clock() - start < budgetMs)) {
      first = false;
      if (this.texIdx < this.textures.length) {
        r.initTexture(this.textures[this.texIdx++]);
        stats.texturesInitialized++;
        continue;
      }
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
  private phase: Phase = 'idle';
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
  /** Subtrees added since the last frame: noteAdded (landblock streaming) and, covered, every direct scene child (scene 'childadded'). */
  private readonly pendingAdded = new Set<THREE.Object3D>();
  /** Covered: the scene's direct children added since the last merge into pendingAdded (SCENE_ADDED_MERGE_MS). */
  private readonly sceneAdded = new Set<THREE.Object3D>();
  private sceneAddedMergeMs = -Infinity;
  /** Counters for tests / the acDebug surface. */
  readonly stats = {
    coverWarms: 0, sweepRenders: 0, texturesInitialized: 0, playCompiles: 0, playUploadRenders: 0, precompiles: 0,
    /** Sliced warms (no KHR_parallel_shader_compile): frames run, compile batches, programs linked, longest frame (ms). */
    sliceSteps: 0, slicedBatches: 0, slicedLinks: 0, sliceMaxStepMs: 0, sliceRefreshes: 0, uploadKindsLinked: 0, variantsCompiled: 0,
    /** KHR path: covered-frame compiles of drawables the cover warm had not compiled yet, and their object count. */
    catchUpCompiles: 0, catchUpObjects: 0,
    /** KHR path: whole-scene catch-up scans, variant batches, compileAsync calls that threw. */
    catchUpScans: 0, variantBatches: 0, compileErrors: 0,
    /**
     * The longest the extras queue got (KHR: faded variants; sliced: also the
     * upload-kind units), and the materials whose variant was skipped because
     * one with the same programSignature was already queued.
     */
    variantQueueMax: 0, variantsSkippedBySignature: 0,
    /**
     * KHR path, covered: main-thread ms (clock) spent in the catch-up, in its
     * whole-scene traversals alone, and in the variant batches; catch-up
     * textures uploaded.
     */
    catchUpMsTotal: 0, catchUpScanMsTotal: 0, variantMsTotal: 0, texturesDrained: 0,
  };
  /** KHR path: drawables some warm has handed to compile (catch-up compiles the rest). */
  private readonly seenDrawables = new WeakSet<THREE.Object3D>();
  /** KHR path: when the last whole-scene catch-up scan ran. */
  private catchUpMs = -Infinity;
  /** KHR path: covered catch-up frames since the last whole-scene scan. */
  private ticksSinceScan = 0;
  private readonly catchUpRoot = new WarmBatchRoot();
  /** KHR path: textures the catch-up found, uploaded under WARM_SLICE_BUDGET_MS a frame. */
  private readonly pendingTextures: THREE.Texture[] = [];
  private readonly texturesQueued = new WeakSet<THREE.Texture>();
  /** KHR path: catch-up / variant compileAsyncs not settled yet (this cover only). */
  private asyncPending = 0;
  /** Bumped when a cover drops: a compileAsync of an earlier cover settles into nothing. */
  private coverEpoch = 0;
  /**
   * KHR path: an arrival (requestWarm) whose warm the tunnel waits for
   * (tunnelHold), until a cover warm started after it has compiled and swept
   * and the catch-up compiles have settled. Cleared when the cover drops.
   */
  private arrivalOwed = false;
  /** The generation of the cover warm the arrival waits on (-1: none started yet). */
  private arrivalGen = -1;
  /** That warm's sweep has run all its passes. */
  private arrivalSwept = false;
  /** The running sliced cover warm (no KHR_parallel_shader_compile). */
  private coverJob: SlicedWarmJob | null = null;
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
  private readonly pendingExtras: Array<{ upload: THREE.Object3D } | { object: THREE.Object3D; material: THREE.Material; variant: THREE.Material; signature: string }> = [];
  /** Base materials whose variant is queued (only once variantFor returned one), or skipped by signature. */
  private readonly variantQueued = new WeakSet<THREE.Material>();
  /** programSignatures whose faded variant is queued (one compile serves every material with that signature). */
  private readonly variantSignatures = new Set<string>();
  /**
   * Materials skipped for a signature whose unit has not been batched yet: if
   * that unit is dropped because its object despawned first, the first of
   * them still in the scene queues the signature again.
   */
  private readonly signatureWaiters = new Map<string, Array<{ object: THREE.Object3D; material: THREE.Material }>>();
  /** startCoverWarm's compileAsync threw once already (warned). */
  private warnedCompileError = false;
  /** KHR path: variant units in the next batch, sized from the last batch's ms per unit to WARM_SLICE_BUDGET_MS. */
  private variantBatchSize = 8;
  private readonly uploadBatch = new WarmBatchRoot();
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
  /**
   * PERF.p1-warm-timeline - what each tick did, and why (debug pages only:
   * null without debugGlobalsEnabled(), so every probe below is one branch).
   */
  private readonly tl: WarmupTimeline | null;

  constructor(
    private readonly renderer: WarmupRenderer,
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.PerspectiveCamera,
    private readonly opts: RendererWarmupOptions,
  ) {
    this.uploadRoot.matrixWorldAutoUpdate = false;
    this.uploadRoot.overrideMaterial = this.uploadMaterial;
    this.clock = opts.clock ?? (() => performance.now());
    this.tl = debugGlobalsEnabled() ? new WarmupTimeline() : null;
    // PERF.p1-warm-cost - under the cover, every direct child the scene gains
    // (a server object's CreateObject, an emitter, a projectile: scene.add
    // dispatches 'childadded') is walked by the next frame's catch-up, not
    // left to the next whole-scene scan (at most every SCENE_ADDED_MERGE_MS).
    // Nothing else hears it; the warmup lives as long as its scene (no
    // dispose path).
    scene.addEventListener('childadded', (e: { child: THREE.Object3D }) => {
      if (this.warmedThisCover && this.opts.isCovered()) this.sceneAdded.add(e.child);
    });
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
    this.tl?.noteRequestWarm();
    this.arrivalOwed = true;
    this.arrivalGen = -1;
    this.arrivalSwept = false;
    this.dirty = true;
    this.warmedThisCover = false;
    this.coverSinceMs = null;
  }

  /** A subtree was added to the scene (landblock streaming): compile it during play if that is free. */
  noteAdded(object: THREE.Object3D): void {
    this.pendingAdded.add(object);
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

  /**
   * PERF.p1-warm-misses - NOT WIRED, and NO LONGER A CORRECT HOLD: the
   * tunnel hold was dropped (2026-11-30), main.ts portalTunnelHold no longer
   * reads this, and since PERF.p1-warm-cost done is declared without a
   * whole-scene scan, so content found only by the next scan (a material
   * swap, a child added below a scene child) may still be uncompiled when
   * this reads false. Kept as a diagnostic. It was: the portal-space tunnel's CONTINUE waits while this is true
   * (portalTunnelHold -> GameUI.teleportTick -> TeleportAnimation.update,
   * capped there by TELEPORT_ANIM_WARM_HOLD_MAX_TIME, never for a logoff). Without KHR_parallel_shader_compile: `slicing`. With
   * it: an arrival's warm under the cover has not yet compiled the scene AND
   * run its sweep, or a catch-up / variant compileAsync is still linking. At a
   * 4x CPU throttle the cover lifted while the scene compile was still pending
   * (sweepRenders 0) and the world's first draws compiled what the warm had
   * not. False once that is done (later streaming does not re-arm it), when
   * nothing asked for a warm, when uncovered, when the context is lost, and
   * while the tab is hidden: there compileAsync's setTimeout polls are clamped
   * (about 1 s, far longer after minutes hidden), so the hold would run to
   * the cap and delay LoginComplete with nobody watching. A tab shown again
   * mid-hold holds again until the warm is done or the cap (still counted
   * from the start of CONTINUE).
   */
  get tunnelHold(): boolean {
    if (this.slicing) return true;
    if (!this.arrivalOwed || !this.parallelCompile || this.contextLost() || documentHidden()) return false;
    // Done is declared only by tick (latchArrivalIfDone).
    return this.opts.isCovered();
  }

  /**
   * The arrival's cover warm compiled and swept, nothing it started is still
   * linking, and no faded variant is still queued (the player's own faded
   * copy reached a visible frame at 4x). Catch-up textures drain best-effort.
   */
  private arrivalWarmDone(): boolean {
    return this.arrivalSwept && this.asyncPending === 0 && this.pendingExtras.length === 0;
  }

  /**
   * Clear the arrival's hold once its warm is done. Later streaming does not
   * re-arm it. (No forced whole-scene scan here any more: with the hold
   * unwired it served nothing - PERF.p1-warm-cost.)
   */
  private latchArrivalIfDone(): void {
    if (this.arrivalOwed && this.arrivalWarmDone()) this.arrivalOwed = false;
  }

  private contextLost(): boolean {
    try { return this.renderer.getContext?.()?.isContextLost?.() === true; } catch { return false; }
  }

  /** The warm's phase, for diagnostics (CompileTrace). */
  get phaseName(): string { return this.phase; }

  /**
   * PERF.p1-warm-timeline - the ticks that did work or changed phase, oldest
   * first (window.__ac.rendererWarmup.timeline()); null without debug globals.
   */
  timeline(): TimelineRecord[] | null {
    return this.tl ? this.tl.records() : null;
  }

  /** The timeline's committed count (committed - capacity were dropped by the ring), capacity and swallowed recorder faults; null without debug globals. */
  timelineStats(): { committed: number; capacity: number; faults: number } | null {
    return this.tl ? { committed: this.tl.committed, capacity: this.tl.capacity, faults: this.tl.faults } : null;
  }

  /** Call once per frame, before the regular scene render. */
  tick(nowMs: number): void {
    const tl = this.tl;
    if (!tl) {
      this.tickInner(nowMs);
      return;
    }
    tl.begin(nowMs, false, this.phase);
    const t0 = performance.now();
    try {
      this.tickInner(nowMs);
    } finally {
      if (tl.end(this.phase, performance.now() - t0)) {
        tl.commit(this.pendingExtras.length, this.pendingAdded.size, this.sceneAdded.size,
          this.signatureWaiters.size, this.asyncPending, this.pendingTextures.length);
      }
    }
  }

  /** Time `fn` into a timeline step (performance.now: never the warm's own clock, which tests step). */
  private timed(step: StepName, fn: () => void): void {
    const t0 = performance.now();
    try { fn(); } finally { this.tl!.step(step, performance.now() - t0); }
  }

  private tickInner(nowMs: number): void {
    const tl = this.tl;
    const version = this.opts.contentVersion();
    if (version !== this.lastVersion) {
      this.lastVersion = version;
      this.lastVersionChangeMs = nowMs;
      tl?.why(WHY.versionMoved);
    }

    const covered = this.opts.isCovered();
    tl?.setCovered(covered);
    if (!covered) {
      // Visible gameplay: abandon any cover-time work immediately — never
      // render an extra pass or upload synchronously while the world shows.
      if (this.phase !== 'idle') {
        this.phase = 'idle';
        this.generation++;
        this.dirty = true; // finish it under the next cover
      }
      this.coverJob = null;
      if (this.coverSinceMs !== null) {
        this.coverEpoch++;
        this.asyncPending = 0;
        this.arrivalOwed = false;
        this.pendingTextures.length = 0; // a texture left over is uploaded by its first draw, as before
        this.sceneAdded.clear();
      }
      this.coverSinceMs = null;
      this.warmedThisCover = false;
      if (!tl) {
        this.runPrecompiles();
        this.warmAddedDuringPlay();
        return;
      }
      if (this.pendingPrecompile.length > 0 || this.precompileJob) this.timed('precompile', () => this.runPrecompiles());
      if (this.pendingAdded.size > 0) {
        tl.why(WHY.noteAdded);
        this.timed('playWarm', () => this.warmAddedDuringPlay());
      }
      return;
    }

    this.precompileJob = null;
    if (this.coverSinceMs === null) this.coverSinceMs = nowMs;

    this.latchArrivalIfDone();
    if (this.parallelCompile && this.warmedThisCover) {
      // The cover warm has traversed the scene: compile what came after it.
      const start = this.clock();
      this.catchUpCover(nowMs);
      const caughtUp = this.clock();
      this.stats.catchUpMsTotal += caughtUp - start;
      if (this.pendingExtras.length > 0) {
        if (tl) this.timed('variantBatch', () => this.stepVariantsAsync());
        else this.stepVariantsAsync();
        this.stats.variantMsTotal += this.clock() - caughtUp;
      }
      if (tl && this.pendingTextures.length > 0) this.timed('textureDrain', () => this.drainTextures(start));
      else this.drainTextures(start);
    } else {
      // Under the cover a full warm subsumes per-subtree compiles.
      this.pendingAdded.clear();
      this.sceneAdded.clear();
    }

    if (this.phase === 'sweeping') {
      if (tl) this.timed('sweepPass', () => this.renderSweepPass());
      else this.renderSweepPass();
      this.latchArrivalIfDone(); // the arrival's last pass: done this frame if nothing else is owed
      return;
    }
    if (!this.parallelCompile) {
      this.tickSlicedCover(nowMs, version);
      return;
    }
    if (this.phase === 'compiling') return;

    const changed = this.dirty || version !== this.warmedVersion;
    if (!changed) return;
    const quiet = nowMs - this.lastVersionChangeMs >= QUIET_MS;
    const waitedOut = !this.warmedThisCover && nowMs - this.coverSinceMs >= MAX_WAIT_MS;
    if (!quiet && !waitedOut) return;
    if (tl) tl.why((quiet ? WHY.quiet : 0) | (waitedOut ? WHY.waitedOut : 0) | (this.warmedThisCover ? WHY.reWarm : 0));
    this.startCoverWarm(version, nowMs);
  }

  private startCoverWarm(version: number, nowMs: number): void {
    this.dirty = false;
    this.warmedThisCover = true;
    this.warmedVersion = version;
    this.stats.coverWarms++;
    const gen = ++this.generation;
    if (this.arrivalOwed && !this.arrivalSwept) this.arrivalGen = gen;

    // 1. Textures — uploaded now rather than on first draw.
    const drawables: THREE.Object3D[] = [];
    this.initTextures(this.scene, drawables, this.tl ? nowMs : null);
    // The faded variants (variantFor) of what the scene draws, compiled over the next covered frames.
    if (this.tl) this.timed('queueVariants', () => this.queueVariants(drawables));
    else this.queueVariants(drawables);
    this.catchUpMs = nowMs; // the traversal just made is the first whole-scene scan
    this.ticksSinceScan = 0; // and the scan period counts from it too

    // 2. Programs — compiled against the canvas (render target null), since
    // the program cache key depends on the target's colour space / tone mapping.
    this.phase = 'compiling';
    const prevTarget = this.renderer.getRenderTarget();
    this.renderer.setRenderTarget(null);
    let compiled: Promise<unknown>;
    const tl = this.tl;
    const t0 = tl ? performance.now() : 0;
    try {
      compiled = this.renderer.compileAsync(this.scene, this.camera);
      if (tl) { tl.step('compileAsyncCall', performance.now() - t0); tl.compileAsync(drawables.length); }
    } catch (err) {
      if (tl) tl.step('compileAsyncCall', performance.now() - t0);
      // A synchronous throw (a lost context mid-compile): this warm is over, never stuck in 'compiling'.
      this.stats.compileErrors++;
      if (!this.warnedCompileError) {
        this.warnedCompileError = true;
        console.warn(`[RendererWarmup] cover warm compileAsync threw: ${err instanceof Error ? err.message : String(err)}`);
      }
      this.phase = 'idle';
      if (this.arrivalGen === gen) this.arrivalSwept = true;
      return;
    } finally {
      this.renderer.setRenderTarget(prevTarget);
    }
    const startSweep = () => {
      if (gen !== this.generation || this.phase !== 'compiling') return;
      this.phase = 'sweeping';
      this.sweepIndex = 0;
    };
    compiled.then(startSweep, startSweep);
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
      this.generation++;
      this.coverJob = new SlicedWarmJob(this.scene, this.scene, this.camera, this.everCompiled);
    }
    const job = this.coverJob;
    this.absorbNewContent(job);
    const ranJob = !job.done;
    if (ranJob) {
      if (this.tl) this.timed('sliceStep', () => this.runSlice(job));
      else this.runSlice(job);
    }
    this.absorbNewContent(job);
    if (!job.done) {
      this.phase = 'slicing';
      return;
    }
    for (const [kind, rep] of job.takeNewKinds()) if (!this.uploadKindsLinked.has(kind)) this.pendingExtras.push({ upload: rep });
    if (this.tl) this.timed('queueVariants', () => this.queueVariants(job.takeNewObjects()));
    else this.queueVariants(job.takeNewObjects());
    if (this.pendingExtras.length > 0) {
      if (!ranJob) {
        if (this.tl) this.timed('variantBatch', () => this.stepExtras());
        else this.stepExtras();
      }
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
   *    CompileTrace's details).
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
        const target = 'upload' in unit ? unit.upload : unit.object;
        if (!attachedTo(target, this.scene)) { // another object of its kind comes with the next refresh
          if (!('upload' in unit)) this.variantSignatureDropped(unit.signature); // ...and so may another object with this signature
          continue;
        }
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
        } catch {
          // Not compiled: left to the first draw, as before; a variant's
          // signature is free again for a waiting or later material (one try
          // each, as in stepVariantsAsync), and this frame stops here.
          this.stats.compileErrors++;
          if (!('upload' in unit)) this.variantSignatureDropped(unit.signature);
          break;
        } finally {
          this.uploadBatch.items = [];
          m.material = material;
        }
        if ('upload' in unit) this.stats.uploadKindsLinked++;
        else { this.stats.variantsCompiled++; this.variantSignatureServed(unit.signature); }
        for (const p of r.info.programs ?? []) {
          if (this.linked.has(p)) continue;
          this.linked.add(p);
          p.getUniforms();
          this.stats.slicedLinks++;
        }
      }
    } finally {
      r.setRenderTarget(prevTarget);
    }
  }

  /**
   * The materials an object will draw with later in the same world
   * (RendererWarmupOptions.variantFor: a server object's faded copy), queued
   * once per programSignature (a material sharing one already queued is
   * skipped: the same faded program serves it).
   */
  private queueVariants(objects: readonly THREE.Object3D[]): void {
    const variantFor = this.opts.variantFor;
    if (!variantFor) return;
    for (const o of objects) {
      // A material is queued once, by the first object that has a variant
      // for it (a static prop sharing it has none).
      for (const material of materialsOf(o)) {
        if (this.variantQueued.has(material)) continue;
        // PERF.p1-warm-cost - every fade makes fresh owned copies, and every
        // palette its own shared material: one variant per programSignature.
        const tl = this.tl;
        let signature: string;
        if (tl) {
          const t0 = performance.now();
          signature = programSignature(o, material);
          tl.signature(performance.now() - t0);
        } else signature = programSignature(o, material);
        if (this.variantSignatures.has(signature)) {
          this.variantQueued.add(material);
          this.stats.variantsSkippedBySignature++;
          this.signatureWaiters.get(signature)?.push({ object: o, material });
          continue;
        }
        let variant: THREE.Material | null = null;
        const t1 = tl ? performance.now() : 0;
        try { variant = variantFor(o, material); } catch { variant = null; }
        if (tl) tl.variantFor(performance.now() - t1);
        if (!variant) continue;
        this.variantQueued.add(material);
        this.variantSignatures.add(signature);
        this.signatureWaiters.set(signature, []);
        this.pendingExtras.push({ object: o, material, variant, signature });
      }
    }
    this.stats.variantQueueMax = Math.max(this.stats.variantQueueMax, this.pendingExtras.length);
  }

  /** A signature's variant was handed to compile: its waiters are served. */
  private variantSignatureServed(signature: string): void {
    this.signatureWaiters.delete(signature);
  }

  /** A signature's unit was dropped uncompiled (its object left the scene first): the waiters still in the scene queue it again. */
  private variantSignatureDropped(signature: string): void {
    this.variantSignatures.delete(signature);
    const waiters = this.signatureWaiters.get(signature) ?? [];
    this.signatureWaiters.delete(signature);
    for (const w of waiters) this.variantQueued.delete(w.material);
    this.queueVariants(waiters.filter(w => attachedTo(w.object, this.scene)).map(w => w.object));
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
    job.refresh(this.scene);
  }

  /** One budgeted step of a sliced job, compiled for the canvas (render target null) as compileAsync is. */
  private runSlice(job: SlicedWarmJob): void {
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const t0 = this.clock();
    try {
      r.setRenderTarget(null);
      this.stats.slicedLinks += job.step(r, this.clock, WARM_SLICE_BUDGET_MS, this.linked, this.stats);
    } finally {
      r.setRenderTarget(prevTarget);
    }
    this.stats.sliceSteps++;
    this.stats.sliceMaxStepMs = Math.max(this.stats.sliceMaxStepMs, this.clock() - t0);
  }

  /**
   * KHR path, covered: compileAsync (against the scene's lights, for the
   * canvas) the drawables no warm has compiled - objects added since the
   * cover warm's traversal, or carrying a material it never saw - and queue
   * their faded variants and textures. Scans the subtrees added since the
   * last frame (noteAdded, and the scene's direct children) every frame, and
   * the whole scene at most every QUIET_MS and every CATCH_UP_SCAN_TICKS
   * calls (material swaps and children added deeper are found only there).
   */
  private catchUpCover(nowMs: number): void {
    const fresh: THREE.Object3D[] = [];
    const textures = new Set<THREE.Texture>();
    const visit = (o: THREE.Object3D): void => {
      if (!isDrawable(o)) return;
      const mats = materialsOf(o);
      let unseen = !this.seenDrawables.has(o);
      for (const m of mats) if (!this.everCompiled.has(m)) unseen = true;
      if (!unseen) return;
      this.seenDrawables.add(o);
      fresh.push(o);
      for (const m of mats) { collectMaterialTextures(m, textures); this.everCompiled.add(m); }
    };
    const tl = this.tl;
    this.ticksSinceScan++;
    // The scan also walks the scene's new children, so it keeps their SCENE_ADDED_MERGE_MS spacing too.
    if (nowMs - this.catchUpMs >= QUIET_MS && this.ticksSinceScan >= CATCH_UP_SCAN_TICKS
      && nowMs - this.sceneAddedMergeMs >= SCENE_ADDED_MERGE_MS) {
      this.catchUpMs = nowMs;
      this.ticksSinceScan = 0;
      this.stats.catchUpScans++;
      this.pendingAdded.clear();
      this.sceneAdded.clear(); // walked by this scan, which counts as their merge
      this.sceneAddedMergeMs = nowMs;
      const scanStart = this.clock();
      const t0 = tl ? performance.now() : 0;
      this.scene.traverse(visit);
      if (tl) { tl.why(WHY.scan); tl.step('catchUpScan', performance.now() - t0); }
      this.stats.catchUpScanMsTotal += this.clock() - scanStart;
    } else {
      if (tl && nowMs - this.catchUpMs >= QUIET_MS) tl.why(WHY.tickGate);
      if (tl && this.pendingAdded.size > 0) tl.why(WHY.noteAdded);
      if (this.sceneAdded.size > 0 && nowMs - this.sceneAddedMergeMs >= SCENE_ADDED_MERGE_MS) {
        tl?.why(WHY.childaddedMerge);
        this.sceneAddedMergeMs = nowMs;
        for (const o of this.sceneAdded) this.pendingAdded.add(o);
        this.sceneAdded.clear();
      }
      if (tl && this.pendingAdded.size > 0) {
        const t0 = performance.now();
        for (const o of this.pendingAdded) if (attachedTo(o, this.scene)) o.traverse(visit);
        tl.step('catchUpWalk', performance.now() - t0);
      } else {
        for (const o of this.pendingAdded) if (attachedTo(o, this.scene)) o.traverse(visit);
      }
      this.pendingAdded.clear();
    }
    if (fresh.length === 0) return;
    for (const t of textures) {
      if (t.image == null || this.texturesQueued.has(t)) continue;
      this.texturesQueued.add(t);
      this.pendingTextures.push(t);
    }
    if (tl) this.timed('queueVariants', () => this.queueVariants(fresh));
    else this.queueVariants(fresh);
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    this.catchUpRoot.items = fresh;
    const t1 = tl ? performance.now() : 0;
    try {
      r.setRenderTarget(null);
      this.trackAsync(r.compileAsync(this.catchUpRoot, this.camera, this.scene));
    } catch {
      this.stats.compileErrors++; // best-effort: the first draw compiles them, as before
    } finally {
      this.catchUpRoot.items = [];
      r.setRenderTarget(prevTarget);
      if (tl) { tl.step('catchUpCompile', performance.now() - t1); tl.compileAsync(fresh.length); }
    }
    this.stats.catchUpCompiles++;
    this.stats.catchUpObjects += fresh.length;
  }

  /**
   * KHR path: the queued faded variants (variantFor) in one batch a frame,
   * sized so the batch fits WARM_SLICE_BUDGET_MS by the last batch's cost per
   * unit (program creation for a new key dominates): each object swapped to
   * its variant(s), one compileAsync over them (one light walk), every
   * material restored in the same call. stepExtras without the link waits:
   * the driver links them off the main thread.
   */
  private stepVariantsAsync(): void {
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const originals = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
    const variants: THREE.Material[] = [];
    const signatures: string[] = [];
    const t0 = this.clock();
    try {
      r.setRenderTarget(null);
      while (this.pendingExtras.length > 0 && variants.length < this.variantBatchSize) {
        const unit = this.pendingExtras.shift()!;
        if ('upload' in unit) continue; // only the sliced path queues upload-kind units
        // Despawned before its batch: the next material with its signature queues it again.
        if (!attachedTo(unit.object, this.scene)) { this.variantSignatureDropped(unit.signature); continue; }
        const m = unit.object as THREE.Mesh;
        if (!originals.has(m)) originals.set(m, m.material);
        const cur = m.material;
        m.material = Array.isArray(cur) ? cur.map(x => (x === unit.material ? unit.variant : x)) : unit.variant;
        variants.push(unit.variant);
        signatures.push(unit.signature);
      }
      if (originals.size === 0) return;
      this.uploadBatch.items = [...originals.keys()];
      this.tl?.compileAsync(originals.size);
      try {
        this.trackAsync(r.compileAsync(this.uploadBatch, this.camera, this.scene));
      } catch {
        this.stats.compileErrors++; // not compiled: left to the fade's first draw, as before
        // Not compiled: the signature is free again, and a waiting (or later)
        // material with it queues its own variant. Each attempt uses up a
        // different material (a failed unit's own material stays queued), so a
        // persistent failure costs at most one throw per material - the same
        // as without signatures - and never re-queues within this frame.
        for (const sig of signatures) this.variantSignatureDropped(sig);
        return;
      }
      for (const sig of signatures) this.variantSignatureServed(sig);
      this.stats.variantBatches++;
      for (const v of variants) this.everCompiled.add(v);
      this.stats.variantsCompiled += variants.length;
      const perUnit = (this.clock() - t0) / variants.length;
      this.variantBatchSize = Math.max(1, Math.min(WARM_SLICE_MAX_OBJECTS,
        perUnit > 0 ? Math.floor(WARM_SLICE_BUDGET_MS / perUnit) : WARM_SLICE_MAX_OBJECTS));
    } finally {
      this.uploadBatch.items = [];
      for (const [m, mat] of originals) m.material = mat;
      r.setRenderTarget(prevTarget);
    }
  }

  /** KHR path: upload queued catch-up textures until WARM_SLICE_BUDGET_MS since `start` (at least one a frame). */
  private drainTextures(start: number): void {
    let first = true;
    while (this.pendingTextures.length > 0 && (first || this.clock() - start < WARM_SLICE_BUDGET_MS)) {
      first = false;
      try {
        this.renderer.initTexture(this.pendingTextures.shift()!);
        this.stats.texturesInitialized++;
        this.stats.texturesDrained++;
        this.tl?.textureUpload();
      } catch {
        this.stats.compileErrors++; // best-effort: its first draw uploads it, as before
      }
    }
  }

  /** Count a covered compileAsync until it settles (a later cover's count is its own). */
  private trackAsync(p: Promise<unknown>): void {
    this.asyncPending++;
    const epoch = this.coverEpoch;
    const settled = () => { if (epoch === this.coverEpoch) this.asyncPending--; };
    p.then(settled, settled);
  }

  /**
   * Upload every texture a subtree's materials reference (once each: three.js
   * skips an uploaded texture). `warmStartMs` (timeline on, a cover warm's
   * traversal): also record the traversal / upload times and the scene's size.
   */
  private initTextures(root: THREE.Object3D, drawables: THREE.Object3D[] | null = null, warmStartMs: number | null = null): void {
    const tl = warmStartMs !== null ? this.tl : null;
    const t0 = tl ? performance.now() : 0;
    const materials = tl ? new Set<THREE.Material>() : null;
    let serverObjects = 0;
    const textures = new Set<THREE.Texture>();
    root.traverse(obj => {
      if (tl && obj.userData[SERVER_OBJECT_KEY] !== undefined) serverObjects++;
      const mat = (obj as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
      if (!mat) return;
      if (isDrawable(obj)) {
        this.seenDrawables.add(obj);
        drawables?.push(obj);
      }
      for (const m of Array.isArray(mat) ? mat : [mat]) {
        collectMaterialTextures(m, textures);
        this.everCompiled.add(m); // compileAsync(root) compiles it (the KHR paths)
        materials?.add(m);
      }
    });
    const t1 = tl ? performance.now() : 0;
    for (const t of textures) {
      // A texture with no image data yet (async DAT decode pending) would
      // upload an empty placeholder; leave it to its first real draw.
      if (t.image == null) continue;
      this.renderer.initTexture(t);
      this.stats.texturesInitialized++;
      tl?.textureUpload();
    }
    if (tl && warmStartMs !== null) {
      tl.step('traverseCollect', t1 - t0);
      tl.step('initTextures', performance.now() - t1);
      tl.warmStart({ drawables: drawables?.length ?? 0, materials: materials!.size, serverObjects, textures: textures.size },
        this.coverSinceMs === null ? null : warmStartMs - this.coverSinceMs, warmStartMs - this.lastVersionChangeMs);
    }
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
    if (this.sweepIndex >= total) {
      this.phase = 'idle';
      if (this.generation === this.arrivalGen) this.arrivalSwept = true;
    }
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
        this.initTextures(obj);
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
   */
  private warmAddedDuringPlay(): void {
    if (this.pendingAdded.size === 0) return;
    const added = [...this.pendingAdded].filter(o => o.parent !== null); // not removed again
    this.pendingAdded.clear();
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
        for (const obj of added) {
          this.stats.playCompiles++;
          r.compileAsync(obj, this.camera, this.scene).catch(() => { /* warm is best-effort */ });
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
