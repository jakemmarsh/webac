/**
 * DreamWeave front door: the character preview kit. A live 3D paper doll on a
 * caller-supplied canvas, running in a DOM page before the game engine
 * exists, fed piece by piece from the hosted character-creation set.
 *
 * The kit owns everything it draws with: its own WebGLRenderer on the canvas,
 * its own renderer stack over a resident DAT (figure.ts), the fetcher
 * (fetcher.ts), the gmCG3DView camera / light / idle animation from the
 * exported Chargen* modules, and the input (drag to rotate, wheel to zoom).
 * `dispose()` frees only what it created. API: ./README.md.
 *
 * The DOM / GPU edges are injectable (renderer factory, animation frames,
 * ResizeObserver, devicePixelRatio) so the lifecycle is testable without WebGL.
 */
import * as THREE from 'three';
import type { AppearanceInfo } from '@ac/shared';
import { installMirrorAwareCulling, type MirrorCullingRenderer } from '../../../scene/WorldMirror.js';
import { disposeObjectTree } from '../../../models/MaterialOwnership.js';
import {
  APPEARANCE_INITIAL_HEADING, CHARGEN_VIEW_LIGHT_DIRECTION, CHARGEN_VIEW_LIGHT_INTENSITY,
  appearanceZoomedInCamera, appearanceZoomedOutCamera,
} from '../../../ui/ChargenAppearanceView.js';
import { CREATURE_MODE_FOV_DEGREES, CREATURE_MODE_NEAR, placeCreatureModeCamera, type AcVec3 } from '../../../ui/CreatureViewCamera.js';
import { buildCreatureModeScene } from '../../../ui/CreatureViewRender.js';
import { ChargenViewAnimator } from '../../../ui/ChargenViewAnimation.js';
import { ChargenSetFetcher, type FetchFn } from './fetcher.js';
import { PreviewFigures, type CharacterLook, type LookOwner } from './figure.js';
import { createPreviewEffects, type PreviewEffects } from './effects.js';
import { figureSwatchData, resolveSwatches, type SwatchRef } from './swatches.js';
import { PreviewController, type AppearanceDelta, type ControllerEnv, type LookOptions, type PreviewStatus, type ShownFigure, type StatusListener } from './controller.js';
import type { LocalPortalLike } from './localPortal.js';

/** The effects-only frame cap: ~30 fps (two 60 Hz frames, with slack for frame timing jitter). */
export const EFFECTS_FRAME_MS = 1000 / 30 - 2;

/** The slice of THREE.WebGLRenderer the kit uses (a test passes a fake through `createRenderer`). */
export interface PreviewRenderer {
  setClearColor(color: THREE.ColorRepresentation, alpha?: number): void;
  setSize(width: number, height: number, updateStyle?: boolean): void;
  render(scene: THREE.Object3D, camera: THREE.Camera): void;
  dispose(): void;
}

export interface FrameScheduler {
  request(cb: (now: number) => void): number;
  cancel(handle: number): void;
}

/** The slice of ChargenViewAnimator the kit drives (a test passes a fake through `createAnimator`). */
export interface PreviewAnimator {
  bind(group: THREE.Object3D, heritage: number): void;
  start(): boolean;
  stop(): boolean;
  update(dt: number): boolean;
  readonly playing: boolean;
  readonly currentMode: 'idle' | 'rest' | null;
  dispose(): void;
}

/** If the view's animation could not start (its file not resident yet), try again this often, this many times. */
export const ANIMATION_RETRY_MS = 500;
export const ANIMATION_RETRIES = 20;

type ResizeObserverCtor = new (cb: (entries: ReadonlyArray<ResizeObserverEntry>) => void) => { observe(t: Element): void; disconnect(): void };

export interface PreviewOptions {
  /** Where `chargen/v1/` is served (runtime config). Default: same origin, `/`. */
  baseUrl?: string;
  /** Share one fetcher (and its caches) between several previews. */
  fetcher?: ChargenSetFetcher;
  /** Injected for tests / probes. */
  fetch?: FetchFn;
  /** Attach drag-to-rotate and wheel-to-zoom on the canvas. Default true. */
  input?: boolean;
  /** Start zoomed in on the face (true) or on the full body (false, default). */
  zoomedIn?: boolean;
  /** Controller timers and the intent policy (tests). */
  env?: ControllerEnv;
  /** The renderer on `canvas` (default: a THREE.WebGLRenderer with the CORE.18 mirror culling). Throwing = no WebGL. */
  createRenderer?: (canvas: HTMLCanvasElement) => PreviewRenderer;
  /** Animation frames (default requestAnimationFrame). */
  frames?: FrameScheduler;
  /** ResizeObserver (default the global one; null = none). */
  ResizeObserver?: ResizeObserverCtor | null;
  /** devicePixelRatio (default window.devicePixelRatio). */
  devicePixelRatio?: () => number;
  /** The view's animator over the kit's DAT (default ChargenViewAnimator). */
  createAnimator?: (figures: PreviewFigures) => PreviewAnimator;
  /** The figure's Setup DefaultScript player over the kit's scene and DAT (default createPreviewEffects). */
  createEffects?: (scene: THREE.Scene, figures: PreviewFigures) => PreviewEffects;
  /** The controller (default PreviewController); `show` is how a built figure reaches the view. */
  createController?: (
    figures: PreviewFigures, show: (f: ShownFigure) => void, env?: ControllerEnv, liveExtras?: () => Iterable<THREE.Object3D>,
  ) => PreviewController;
}

interface PreviewBase {
  /** Turn the figure by `deltaRad` (positive = clockwise seen from above). */
  rotate(deltaRad: number): void;
  /** Zoom by `step` notches: positive towards the face, negative towards the full body. */
  zoom(step: number): void;
  /**
   * Status changes ('loading' after 150 ms in flight, 'ready', 'partial', 'unavailable'). Returns the
   * unsubscribe. Without WebGL the kit is inert and every subscriber gets 'unavailable' at once.
   */
  onStatus(cb: StatusListener): () => void;
  /** Free what the kit created (renderer, materials, textures, listeners). Idempotent. */
  dispose(): void;
  /** Probe / dev access. */
  readonly debug: { fetcher: ChargenSetFetcher; controller: PreviewController; renderer: PreviewRenderer | null; frames(): number; heading(): number };
}

export interface CharacterPreview extends PreviewBase {
  /** Show the creator's choices (dreamweave/onboarding creatorCharacterInfo(...).appearance). */
  setAppearance(heritage: number, gender: number, appearance: AppearanceInfo): Promise<void>;
  /** The pointer / keyboard rests on an option (null = it left): its pieces are fetched after 150 ms. */
  prefetchIntent(delta: AppearanceDelta | null): void;
  /**
   * Real colours for the creator's swatches (see ./swatches.ts): each ref's colour as `#rrggbb` from the set's palette
   * data for that heritage + sex, null where the set does not carry it. Fetches the palettes it needs. A colour the set does not carry is null; a failed fetch REJECTS (transient: ask again later).
   */
  swatchColors(heritage: number, gender: number, refs: readonly SwatchRef[]): Promise<Array<string | null>>;
}

export interface LookPreview extends PreviewBase {
  /**
   * Show a character's summary `look` (contract v1, as received) for its heritage + sex (the summary's
   * character fields). Pieces the set lacks fall back to the base figure ('partial'); null draws the default figure.
   * `{ useLocal: true }` first reads those pieces from the player's own portal.dat (only with `localPortal` given).
   */
  setLook(look: CharacterLook | null, owner: LookOwner, opts?: LookOptions): Promise<void>;
}

export interface LookPreviewOptions extends PreviewOptions {
  /** The player's own portal.dat (localPortal.ts createLocalPortal). The select doll only; absent = hosted set only. */
  localPortal?: LocalPortalLike | null;
}

/** One zoom notch, as a fraction of the full-body -> face travel. */
export const ZOOM_NOTCH = 0.25;
/** Radians of turn per CSS pixel of drag. */
export const DRAG_RADIANS_PER_PX = 0.01;
/** The drawing buffer's largest side, in device pixels. */
export const MAX_BUFFER_SIDE = 4096;
/** Above this zoom the view holds the rest pose (gmCGAppearancePage: zoomed in = StopAnimation). */
const REST_ZOOM = 0.5;

const lerp3 = (a: AcVec3, b: AcVec3, t: number): AcVec3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

function defaultRenderer(canvas: HTMLCanvasElement): PreviewRenderer {
  const r = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, premultipliedAlpha: true });
  installMirrorAwareCulling(r as unknown as MirrorCullingRenderer);
  return r;
}

const defaultFrames: FrameScheduler = {
  request: (cb) => requestAnimationFrame(cb),
  cancel: (h) => cancelAnimationFrame(h),
};

/** A ResizeObserverEntry's CSS content size (contentBoxSize is an array in current browsers, an object in old ones). */
function entrySize(e: ResizeObserverEntry | undefined): { w: number; h: number } | null {
  if (!e) return null;
  const box = e.contentBoxSize as unknown as ResizeObserverSize | ReadonlyArray<ResizeObserverSize> | undefined;
  const b = Array.isArray(box) ? box[0] : (box as ResizeObserverSize | undefined);
  if (b && b.inlineSize > 0 && b.blockSize > 0) return { w: b.inlineSize, h: b.blockSize };
  if (e.contentRect && e.contentRect.width > 0 && e.contentRect.height > 0) return { w: e.contentRect.width, h: e.contentRect.height };
  return null;
}

class PreviewView {
  readonly renderer: PreviewRenderer | null;
  readonly fetcher: ChargenSetFetcher;
  readonly figures: PreviewFigures;
  readonly controller: PreviewController;
  private readonly holder = new THREE.Group();
  private readonly scene: THREE.Scene;
  private readonly camera = new THREE.PerspectiveCamera(CREATURE_MODE_FOV_DEGREES, 1, CREATURE_MODE_NEAR, 100);
  private readonly animator: PreviewAnimator;
  private readonly effects: PreviewEffects;
  private readonly timers: { setTimer(fn: () => void, ms: number): unknown; clearTimer(h: unknown): void };
  private animRetry: unknown = null;
  private animRetries = 0;
  private readonly frameSched: FrameScheduler | null;
  private readonly dpr: () => number;
  private heading = APPEARANCE_INITIAL_HEADING;
  private zoomT: number;
  private zoomTarget: number;
  private heritage = 1;
  /** The shown figure's ObjScale (ShownFigure.objScale): the figure is drawn at it and the camera scaled with it. */
  private objScale = 1;
  private mode: 'idle' | 'rest' | null = null;
  private raf: number | null = null;
  private last = 0;
  private dirty = true;
  /** The frame time of the last draw (the effects-only frame cap). */
  private lastDrawAt = 0;
  /** Whether the effects were live last frame (their end needs one more draw). */
  private effectsLive = false;
  private lost = false;
  private disposed = false;
  private frameCount = 0;
  /** The drawing-buffer size the kit last set (an observed CSS size equal to it is the canvas echoing its attributes). */
  private lastBuffer: { w: number; h: number } | null = null;
  /** Set by our own setSize until the next observer callback: only that callback can be the echo of it. */
  private awaitingEcho = false;
  private echoWarned = false;
  private readonly cleanups: Array<() => void> = [];
  /** Set when there is no WebGL: the kit is inert and reports 'unavailable'. */
  readonly fatal: string | null;

  constructor(private readonly canvas: HTMLCanvasElement, opts: PreviewOptions, local: LocalPortalLike | null = null) {
    this.fetcher = opts.fetcher ?? new ChargenSetFetcher({ baseUrl: opts.baseUrl, fetch: opts.fetch });
    this.figures = new PreviewFigures(this.fetcher, { local, setTimer: opts.env?.setTimer, clearTimer: opts.env?.clearTimer });
    const show = (f: ShownFigure): void => this.showFigure(f);
    // The figure release keeps what the effects draw (their sprite textures): effects.ts liveRoots.
    const liveExtras = () => this.effects.liveRoots();
    this.controller = opts.createController
      ? opts.createController(this.figures, show, opts.env, liveExtras)
      : new PreviewController(this.figures, show, opts.env, liveExtras);
    this.animator = opts.createAnimator ? opts.createAnimator(this.figures) : new ChargenViewAnimator(this.figures.db);
    this.timers = opts.env ?? { setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };
    this.zoomT = this.zoomTarget = opts.zoomedIn ? 1 : 0;
    this.dpr = opts.devicePixelRatio ?? (() => (typeof window !== 'undefined' && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1));
    this.frameSched = opts.frames ?? (typeof requestAnimationFrame !== 'undefined' ? defaultFrames : null);
    // CORE.17.k.b.b.a.e: CreatureMode's ambient 0.3 + ONE distant light of 2.0 along AC (0.3, 1.9, 0.65).
    this.scene = buildCreatureModeScene(this.holder, CHARGEN_VIEW_LIGHT_DIRECTION, CHARGEN_VIEW_LIGHT_INTENSITY);
    // The figure's DefaultScript (the Umbraen smoke body and eyes): effects.ts.
    this.effects = opts.createEffects
      ? opts.createEffects(this.scene, this.figures)
      : createPreviewEffects(this.scene, {
        db: this.figures.db,
        textures: this.figures.textures,
        setupDefaultScript: (id) => this.figures.setups.loadSetupModel(id)?.defaultScript,
      });

    let renderer: PreviewRenderer | null = null;
    let fatal: string | null = null;
    try {
      renderer = (opts.createRenderer ?? defaultRenderer)(canvas);
      renderer.setClearColor(0x000000, 0);
    } catch (e) {
      renderer = null;
      fatal = `WebGL is not available (${e instanceof Error ? e.message : String(e)})`;
    }
    this.renderer = renderer;
    this.fatal = fatal;
    if (!renderer) { this.controller.dispose(); return; }

    this.listen(canvas, 'webglcontextlost', (e) => { e.preventDefault(); this.lost = true; this.stopLoop(); });
    this.listen(canvas, 'webglcontextrestored', () => { this.lost = false; this.dirty = true; this.resize(); this.wake(); });
    const RO = opts.ResizeObserver === undefined ? (typeof ResizeObserver !== 'undefined' ? ResizeObserver : null) : opts.ResizeObserver;
    if (RO) {
      const ro = new RO((entries) => this.resize(entries[entries.length - 1]));
      ro.observe(canvas);
      this.cleanups.push(() => ro.disconnect());
    }
    if (opts.input !== false) this.attachInput();
    this.resize();
    this.wake();
  }

  rotate(deltaRad: number): void {
    if (!Number.isFinite(deltaRad) || !deltaRad) return;
    this.heading = (this.heading + (deltaRad * 180) / Math.PI) % 360;
    this.dirty = true;
    this.wake();
  }

  zoom(step: number): void {
    if (!Number.isFinite(step)) return;
    this.zoomTarget = clamp01(this.zoomTarget + step * ZOOM_NOTCH);
    this.wake();
  }

  onStatus(cb: StatusListener): () => void {
    if (this.fatal) { cb({ state: 'unavailable', reason: this.fatal }); return () => undefined; }
    return this.controller.onStatus(cb);
  }

  frames(): number { return this.frameCount; }

  /** The figure's current heading in degrees (positive = clockwise seen from above). */
  headingDegrees(): number { return this.heading; }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopLoop();
    this.controller.dispose();
    for (const c of this.cleanups.splice(0)) { try { c(); } catch { /* already gone */ } }
    this.clearAnimRetry();
    this.animator.dispose();
    for (const g of [...this.holder.children]) { this.effects.detach(g); this.holder.remove(g); disposeObjectTree(g); }
    this.effects.dispose();
    this.figures.dispose();
    this.renderer?.dispose();
  }

  // -- figure -------------------------------------------------------------

  private showFigure(f: ShownFigure): void {
    if (this.disposed) { disposeObjectTree(f.group); return; }
    // The replaced figure's geometry and owned material copies go (shared cached materials stay:
    // MaterialOwnership's rule); a geometry the new figure shares is simply re-uploaded.
    for (const old of [...this.holder.children]) { this.effects.detach(old); this.holder.remove(old); disposeObjectTree(old); }
    // The world's ObjScale (figure.ts sexObjScale), as the world sets it on the player's model, BEFORE the
    // script starts: its emitter offsets are authored for the scaled body and ride the part's unscaled
    // frame (the Empyrean eye glow sat on the forehead of an unscaled head). draw() scales the camera by
    // the same factor, so the body frames exactly as the retail creator's camera table has it.
    const scale = f.objScale !== undefined && Number.isFinite(f.objScale) && f.objScale > 0 ? f.objScale : 1;
    f.group.scale.setScalar(scale);
    this.objScale = scale;
    this.holder.add(f.group);
    if (f.setupId) this.effects.attach(f.group, f.setupId);
    if (f.heritage !== this.heritage) this.mode = null;
    this.heritage = f.heritage;
    this.animator.bind(f.group, f.heritage);
    if (this.animator.currentMode === null) this.mode = null;
    this.clearAnimRetry();
    this.animRetries = 0;
    this.syncAnimation();
    this.dirty = true;
    this.wake();
  }

  private syncAnimation(): void {
    const want = this.zoomT >= REST_ZOOM ? 'rest' : 'idle';
    if (want === this.mode && this.animator.currentMode !== null) return;
    if (want === 'idle' ? this.animator.start() : this.animator.stop()) { this.mode = want; this.dirty = true; this.clearAnimRetry(); return; }
    // Not startable yet (the animation's file is not resident): try again shortly, a bounded number of times.
    this.mode = null;
    if (this.animRetry === null && this.animRetries < ANIMATION_RETRIES && !this.disposed) {
      this.animRetries++;
      this.animRetry = this.timers.setTimer(() => {
        this.animRetry = null;
        if (this.disposed || !this.holder.children.length) return;
        this.syncAnimation();
        this.wake();
      }, ANIMATION_RETRY_MS);
    }
  }

  private clearAnimRetry(): void {
    if (this.animRetry !== null) this.timers.clearTimer(this.animRetry);
    this.animRetry = null;
  }

  // -- loop: a frame only while something moves --------------------------

  private wake(): void {
    if (this.raf !== null || this.disposed || this.lost || !this.renderer || !this.frameSched) return;
    this.last = 0;
    this.raf = this.frameSched.request((now) => this.tick(now));
  }

  private tick(now: number): void {
    this.raf = null;
    if (this.disposed || this.lost) return;
    const dt = this.last ? Math.min(0.1, (now - this.last) / 1000) : 0;
    this.last = now;
    let moving = false;
    if (this.zoomT !== this.zoomTarget) {
      this.zoomT += (this.zoomTarget - this.zoomT) * Math.min(1, dt * 10 || 0.1);
      if (Math.abs(this.zoomTarget - this.zoomT) < 1e-3) this.zoomT = this.zoomTarget;
      this.dirty = true;
      moving = true;
    }
    if (this.holder.children.length) {
      this.syncAnimation();
      if (this.animator.update(dt)) this.dirty = true;
      if (this.animator.playing) moving = true;
    }
    // Live emitters keep the loop running while they last (an endless one, the Umbraen smoke, for as long as
    // the figure is up). Alone they redraw at most EFFECTS_FRAME_MS apart: a front door page left open on a
    // figure with an endless emitter need not draw at the display's full rate.
    const effectsLive = this.effects.update(dt);
    if (effectsLive) {
      moving = true;
      if (now - this.lastDrawAt >= EFFECTS_FRAME_MS) this.dirty = true;
    } else if (this.effectsLive) {
      // A finite script just ended: draw the frame without its last particles (the cap may have skipped it).
      this.dirty = true;
    }
    this.effectsLive = effectsLive;
    if (this.dirty) { this.draw(); this.dirty = false; this.lastDrawAt = now; }
    if (moving && this.frameSched) this.raf = this.frameSched.request((t) => this.tick(t));
  }

  private stopLoop(): void {
    if (this.raf !== null) this.frameSched?.cancel(this.raf);
    this.raf = null;
  }

  private draw(): void {
    const w = this.canvas.width, h = this.canvas.height;
    if (!w || !h || !this.renderer) return;
    const k = this.objScale;
    const at = lerp3(appearanceZoomedOutCamera(this.heritage), appearanceZoomedInCamera(this.heritage), this.zoomT);
    // The retail table's camera is for an unscaled figure: scaled about the origin with the figure (and the
    // near plane with it), the body draws exactly as it would unscaled. Only what does not scale with the
    // figure changes: the DefaultScript's emitter offsets and sprite sizes, now in the world's proportions.
    const pos: AcVec3 = [at[0] * k, at[1] * k, at[2] * k];
    if (this.camera.near !== CREATURE_MODE_NEAR * k) this.camera.near = CREATURE_MODE_NEAR * k;
    placeCreatureModeCamera(this.camera, pos, CREATURE_MODE_FOV_DEGREES, w / h);
    this.holder.rotation.set(0, (this.heading * Math.PI) / 180, 0);
    this.renderer.render(this.scene, this.camera);
    this.frameCount++;
  }

  /**
   * Size the drawing buffer to the canvas's CSS box x devicePixelRatio (from
   * the ResizeObserver entry when there is one, else the canvas, else its
   * parent), capped at MAX_BUFFER_SIDE. A canvas with no CSS size takes its
   * size from its own width / height attributes, so each resize would feed
   * the next (x dpr per round): an observed size equal to the buffer the kit
   * just set is that echo, and is ignored.
   */
  private resize(entry?: ResizeObserverEntry): void {
    if (this.disposed || !this.renderer) return;
    let css = entrySize(entry);
    if (!css && this.canvas.clientWidth > 0 && this.canvas.clientHeight > 0) css = { w: this.canvas.clientWidth, h: this.canvas.clientHeight };
    const parent = this.canvas.parentElement;
    if (!css && parent && parent.clientWidth > 0 && parent.clientHeight > 0) css = { w: parent.clientWidth, h: parent.clientHeight };
    if (!css) return;
    const dpr = this.dpr();
    // The echo of an unsized canvas arrives in the first observer callback after our own setSize, reporting
    // exactly the buffer we set. Any other callback (a real layout change, even to that size) is honoured.
    const echo = entry !== undefined && this.awaitingEcho;
    if (entry !== undefined) this.awaitingEcho = false;
    if (echo && this.lastBuffer && dpr !== 1 && Math.round(css.w) === this.lastBuffer.w && Math.round(css.h) === this.lastBuffer.h) {
      if (!this.echoWarned) { this.echoWarned = true; console.warn('[frontdoor preview] the canvas has no CSS size: give it one (README)'); }
      return;
    }
    const w = Math.max(1, Math.min(MAX_BUFFER_SIDE, Math.round(css.w * dpr)));
    const h = Math.max(1, Math.min(MAX_BUFFER_SIDE, Math.round(css.h * dpr)));
    if (this.canvas.width === w && this.canvas.height === h) { this.lastBuffer ??= { w, h }; return; }
    this.renderer.setSize(w, h, false);
    this.lastBuffer = { w, h };
    this.awaitingEcho = true;
    this.dirty = true;
    this.wake();
  }

  // -- input --------------------------------------------------------------

  private attachInput(): void {
    let dragId: number | null = null;
    let lastX = 0;
    if (this.canvas.style) this.canvas.style.touchAction = 'none';
    this.listen(this.canvas, 'pointerdown', (e) => {
      const p = e as PointerEvent;
      dragId = p.pointerId; lastX = p.clientX;
      try { this.canvas.setPointerCapture(p.pointerId); } catch { /* synthetic events */ }
    });
    this.listen(this.canvas, 'pointermove', (e) => {
      const p = e as PointerEvent;
      if (p.pointerId !== dragId) return;
      // Dragging right turns the figure's front towards the right: counter-clockwise seen from above, which is negative.
      this.rotate(-(p.clientX - lastX) * DRAG_RADIANS_PER_PX);
      lastX = p.clientX;
    });
    const end = (e: Event): void => { if ((e as PointerEvent).pointerId === dragId) dragId = null; };
    this.listen(this.canvas, 'pointerup', end);
    this.listen(this.canvas, 'pointercancel', end);
    this.listen(this.canvas, 'wheel', (e) => {
      const w = e as WheelEvent;
      if (!w.deltaY) return;
      w.preventDefault();
      this.zoom(w.deltaY < 0 ? 1 : -1);
    }, { passive: false });
  }

  private listen(t: EventTarget, type: string, fn: (e: Event) => void, opts?: AddEventListenerOptions): void {
    t.addEventListener(type, fn, opts);
    this.cleanups.push(() => t.removeEventListener(type, fn, opts));
  }
}

function base(v: PreviewView): PreviewBase {
  return {
    rotate: (d) => v.rotate(d),
    zoom: (s) => v.zoom(s),
    onStatus: (cb) => v.onStatus(cb),
    dispose: () => v.dispose(),
    debug: { fetcher: v.fetcher, controller: v.controller, renderer: v.renderer, frames: () => v.frames(), heading: () => v.headingDegrees() },
  };
}

/** The creator's paper doll on `canvas`. Without WebGL it is inert and reports 'unavailable'. */
export function createCharacterPreview(canvas: HTMLCanvasElement, opts: PreviewOptions = {}): CharacterPreview {
  const v = new PreviewView(canvas, opts);
  return {
    ...base(v),
    setAppearance: (h, g, a) => (v.fatal ? Promise.resolve() : v.controller.setAppearance(h, g, a)),
    prefetchIntent: (d) => { if (!v.fatal) v.controller.prefetchIntent(d); },
    swatchColors: async (h, g, refs) => {
      if (v.fatal) return refs.map(() => null); // no WebGL: the set is never fetched, so every colour is simply absent
      await v.fetcher.pack(h, g); // a failed fetch rejects: the caller may ask again later
      return resolveSwatches(figureSwatchData(v.figures, h, g), refs);
    },
  };
}

/** A character from a server look snapshot (the character-select screen). Without WebGL it is inert ('unavailable'). */
export function createLookPreview(canvas: HTMLCanvasElement, opts: LookPreviewOptions = {}): LookPreview {
  const v = new PreviewView(canvas, opts, opts.localPortal ?? null);
  return { ...base(v), setLook: (look, owner, o) => (v.fatal ? Promise.resolve() : v.controller.setLook(look, owner, o)) };
}

export type { PreviewStatus, AppearanceDelta, CharacterLook, LookOwner, LookOptions };
