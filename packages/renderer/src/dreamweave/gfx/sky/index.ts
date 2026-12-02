/**
 * Enhanced Graphics: the Veil night sky (effect `sky`, on from Low). Registers through the GfxRuntime only:
 * one frame hook, three debug switches (`veil`, and `veilProbe` / `veilProbeStars` for gfx-ab) and one debug report (`sky`).
 *
 * - Build: the first Enhanced frame with `sky` on and a sky-object group present starts the build (the star
 *   catalog and the cloud bake, both in the bake worker, then compileAsync of the two programs). Until it is ready the retail dome draws as before.
 *   The CPU results (star arrays and the six baked faces, about 7 MB) are kept for the page's lifetime once made,
 *   so a later build (Classic and back, or an override off and on) creates the objects in that same frame and the
 *   programs compile at its first draw. gfx-ab relies on this: it applies a variant and captures it in one task.
 * - before: stands the Veil in for the retail star dome only when it is ready, the viewer is not in a sealed
 *   interior, the sky group is visible, readDome finds the dome, the dome is visible and not fogged (the server
 *   fog override keeps retail). It records the dome pivot's visibility FIRST, then sets the Veil's uniforms and
 *   draw order from the dome, shows the Veil and hides the pivot (the last change).
 * - after: puts the pivot's visibility back exactly as recorded and hides the Veil, whatever `before` reached.
 * - Effects without `sky` (NO_EFFECTS on the way back to Classic, and any override that turns it off): the root
 *   leaves the scene and every GPU resource is disposed; a build still in flight is discarded when it lands.
 * Classic never attaches the pipeline, so none of this runs there (install.ts).
 */
import type * as THREE from 'three';
import type { GfxEffects } from '../contract.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { GfxFeatureInstaller } from '../runtime.js';
import { CUBE_SIZE, POINT_SIZE_FALLBACK_MAX } from './constants.js';
import { readDome } from './dome.js';
import type { VeilStars } from './stars.js';
import { bakeVeil } from './veilBake.js';
import { createVeilObjects, type VeilObjects } from './veil.js';

export const SKY_HOOK_ID = 'sky';
export const SKY_DEBUG_SWITCH = 'veil';
/** gfx-ab `fx:sky-probe`: the Veil's sky sphere draws flat magenta, so a capture shows whether its output reaches the frame. */
export const SKY_DEBUG_PROBE = 'veilProbe';
/** gfx-ab `fx:sky-probe-stars`: every star fragment draws flat magenta, so a capture shows whether the stars reach the frame. */
export const SKY_DEBUG_PROBE_STARS = 'veilProbeStars';
export const SKY_DEBUG_INFO = 'sky';

/** Where the build's parts come from; tests replace them. */
export interface SkyInstallerDeps {
  /** The six RGBA8 faces and the star data (default: bakeVeil, both made in the bake worker). */
  bake(size: number): Promise<{ faces: Uint8Array[]; stars: VeilStars }>;
  /** The objects from both (default createVeilObjects). */
  create(stars: VeilStars, faces: readonly Uint8Array[], size: number): VeilObjects;
  /** Cube edge (default CUBE_SIZE). */
  size: number;
}

const DEFAULT_DEPS: SkyInstallerDeps = {
  bake: (size) => bakeVeil(size),
  create: createVeilObjects,
  size: CUBE_SIZE,
};

/** ALIASED_POINT_SIZE_RANGE[1] of the renderer's context, or POINT_SIZE_FALLBACK_MAX when it cannot be read. */
export function readMaxPointSize(renderer: THREE.WebGLRenderer): number {
  try {
    const gl = (renderer as Partial<THREE.WebGLRenderer>).getContext?.();
    const range = gl?.getParameter(gl.ALIASED_POINT_SIZE_RANGE) as ArrayLike<number> | null | undefined;
    const max = range ? Number(range[1]) : NaN;
    return Number.isFinite(max) && max >= 1 ? max : POINT_SIZE_FALLBACK_MAX;
  } catch { return POINT_SIZE_FALLBACK_MAX; }
}

export type VeilBuildState = 'idle' | 'baking' | 'compiling' | 'ready' | 'failed';

/** Why the last frame did or did not draw the Veil (debug report). */
export type VeilFrameReason =
  | 'drawn' | 'off' | 'switch' | 'no-sky' | 'building' | 'failed' | 'sealed' | 'sky-hidden' | 'no-dome' | 'dome-hidden' | 'fogged';

export interface SkyFeature {
  readonly state: VeilBuildState;
  readonly objects: VeilObjects | null;
  readonly lastReason: VeilFrameReason;
  /** A promise for the build in flight (tests). */
  readonly building: Promise<void> | null;
}

/** The installer, with its build injectable for tests. `onCreated` hands tests the live feature. */
export function createSkyInstaller(partial: Partial<SkyInstallerDeps> = {}, onCreated?: (f: SkyFeature) => void): GfxFeatureInstaller {
  const deps: SkyInstallerDeps = { ...DEFAULT_DEPS, ...partial };
  return (rt) => {
    let wanted = false;
    let switchOn = true;
    let probeOn = false;
    let probeStarsOn = false;
    let state: VeilBuildState = 'idle';
    let objects: VeilObjects | null = null;
    let building: Promise<void> | null = null;
    let generation = 0;
    let lastReason: VeilFrameReason = 'off';
    let lastError: string | null = null;
    let bakeMs = 0;
    /** The CPU-side results of the first build (never freed: rebuilding them costs a worker bake). */
    let cache: { stars: VeilStars; faces: Uint8Array[] } | null = null;
    /**
     * The one bake in flight (null once it settled into `cache`, or after it failed so a later build can retry). Sky toggled off and
     * on while it runs reuses it instead of starting a second worker.
     */
    let bakeInFlight: Promise<{ stars: VeilStars; faces: Uint8Array[] }> | null = null;
    /** The GPU's largest point size (ALIASED_POINT_SIZE_RANGE[1]), read once at the first drawn frame. */
    let maxPointSize: number | null = null;
    /** The pivot `before` hid this frame and the visibility it had (null when before changed nothing). */
    let saved: { pivot: THREE.Object3D; visible: boolean } | null = null;

    const teardown = (): void => {
      generation++;
      building = null;
      if (objects) {
        objects.root.removeFromParent();
        objects.dispose();
        objects = null;
      }
      state = 'idle';
    };

    const startBuild = (ctx: GfxFrameContext): void => {
      const gen = ++generation;
      if (cache) {
        try {
          objects = deps.create(cache.stars, cache.faces, deps.size);
          state = 'ready';
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
          console.error('[gfx] veil build failed', err);
          state = 'failed';
        }
        return;
      }
      state = 'baking';
      const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
      building = (async () => {
        try {
          // The default bake runs in a worker. Its main-thread fallback (no Worker, or the worker failed) bakes in this thread:
          // about 1.4 s for the 512 cube plus about 130 ms for the catalog, once per page, a visible freeze on that path.
          bakeInFlight ??= deps.bake(deps.size).then(
            (r) => { cache = { stars: r.stars, faces: r.faces }; bakeInFlight = null; return cache; }, // kept even when this build was discarded
            (err: unknown) => { bakeInFlight = null; throw err; },
          );
          const { faces, stars } = await bakeInFlight;
          if (gen !== generation) return;
          bakeMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
          const obj = deps.create(stars, faces, deps.size);
          objects = obj;
          state = 'compiling';
          const r = ctx.renderer as THREE.WebGLRenderer & { compileAsync?: THREE.WebGLRenderer['compileAsync'] };
          if (typeof r.compileAsync === 'function') {
            // compile traverses visible objects only: show the root for the synchronous part of the call.
            obj.root.visible = true;
            let p: Promise<unknown>;
            try { p = r.compileAsync(obj.root, ctx.camera); } finally { obj.root.visible = false; }
            await p;
          }
          if (gen !== generation) return;
          state = 'ready';
        } catch (err) {
          if (gen !== generation) return;
          lastError = err instanceof Error ? err.message : String(err);
          console.error('[gfx] veil build failed', err);
          if (objects) { objects.root.removeFromParent(); objects.dispose(); objects = null; }
          state = 'failed';
        } finally {
          if (gen === generation) building = null;
        }
      })();
    };

    const before = (ctx: GfxFrameContext): void => {
      saved = null;
      if (!wanted || !ctx.effects.sky) { lastReason = 'off'; return; }
      if (!switchOn) { lastReason = 'switch'; return; }
      const env = ctx.env;
      const group = env.skyObjects();
      if (!group) { lastReason = 'no-sky'; return; }
      if (state === 'idle') startBuild(ctx);
      if (state === 'failed') { lastReason = 'failed'; return; }
      if (state !== 'ready' || !objects) { lastReason = 'building'; return; }
      if (env.sealedInterior()) { lastReason = 'sealed'; return; }
      if (!group.visible) { lastReason = 'sky-hidden'; return; }
      const dome = readDome(group);
      if (!dome) { lastReason = 'no-dome'; return; }
      if (!dome.visible) { lastReason = 'dome-hidden'; return; }
      if (dome.fogged) { lastReason = 'fogged'; return; }
      // Record first: `after` restores exactly this, whatever happens below.
      saved = { pivot: dome.pivot, visible: dome.pivot.visible };
      const obj = objects;
      if (maxPointSize === null) maxPointSize = readMaxPointSize(ctx.renderer);
      obj.update({
        timeOfDay: env.timeOfDay(), opacity: dome.opacity, renderOrder: dome.renderOrder, pixelRatio: ctx.renderer.getPixelRatio(), probe: probeOn, probeStars: probeStarsOn, maxPointSize,
      });
      if (obj.root.parent !== ctx.scene) ctx.scene.add(obj.root);
      obj.root.visible = true;
      dome.pivot.visible = false;
      lastReason = 'drawn';
    };

    const after = (): void => {
      if (saved) { saved.pivot.visible = saved.visible; saved = null; }
      if (objects) objects.root.visible = false;
    };

    rt.pipeline.addFrameHook({ id: SKY_HOOK_ID, before, after });
    rt.onEffects((e: Readonly<GfxEffects>) => {
      wanted = e.sky;
      if (!e.sky) teardown();
    });
    rt.debugSwitch(SKY_DEBUG_SWITCH, (on) => { switchOn = on; });
    rt.debugSwitch(SKY_DEBUG_PROBE, (on) => { probeOn = on; });
    rt.debugSwitch(SKY_DEBUG_PROBE_STARS, (on) => { probeStarsOn = on; });
    rt.debugInfo(SKY_DEBUG_INFO, () => ({
      // pending: a build is in flight; gfx-ab waits until no report says so before it captures (WARM_PENDING_JS).
      wanted, switch: switchOn, state, pending: state === 'baking' || state === 'compiling', lastReason, error: lastError,
      stars: objects?.starCount ?? null, bakeMs: Math.round(bakeMs), maxPointSize, inScene: objects?.root.parent != null,
    }));

    onCreated?.({
      get state() { return state; },
      get objects() { return objects; },
      get lastReason() { return lastReason; },
      get building() { return building; },
    });
  };
}

export const installSky: GfxFeatureInstaller = createSkyInstaller();
