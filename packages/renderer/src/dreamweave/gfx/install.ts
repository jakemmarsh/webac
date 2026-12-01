/**
 * Enhanced Graphics - the one install call main.ts makes (DreamWeave edition only).
 *
 * Follows the GfxController: while `active` is 'classic' nothing of the pipeline is attached (no
 * frame hook, no retail shader extension, no GPU targets), so Classic renders exactly as upstream.
 * On the first non-classic state it installs the shader extension and the frame hook; on the way
 * back to classic it removes both and frees every target. Changes apply synchronously inside the
 * subscribe callback, so a setPreset() takes effect on the very next SceneManager.render().
 *
 * The frame-time shed is wired regardless of the preset: DynamicResolution asks it first, and the
 * controller's shed() returns false at 'classic', which leaves the resolution rules as they were.
 *
 * Wave B seam: the shader extension is the registry's scaffold (shaderRegistry.ts), whose first frame
 * hook sets its uniforms; the effect phases register through one GfxRuntime (runtime.ts), installed once
 * here, and hear the effects in force through one controller subscription fanned out to them
 * (NO_EFFECTS on the way back to Classic and on uninstall).
 */
import type * as THREE from 'three';
import { setRetailShaderExtension, type RetailShaderExtension } from '../../models/RetailLighting.js';
import { GFX_DEBUG_HANDLE, NO_EFFECTS, type GfxController, type GfxState } from './contract.js';
import { NULL_ENV, type GfxWorldEnv } from './env.js';
import { GfxPipeline } from './GfxPipeline.js';
import { installLights, setWeaponLightsEnabled } from './lights/index.js';
import { installLook } from './look/index.js';
import { installPost } from './post/index.js';
import { GfxEffectsFanout, type GfxFeatureInstaller, type GfxRuntime } from './runtime.js';
import { createRetailShaderRegistry, type RetailShaderRegistry } from './shaderRegistry.js';

/** The parts of SceneManager install touches (structural, so tests pass a plain object). */
export interface GfxSceneHost {
  scene: THREE.Scene;
  camera: THREE.Camera;
  frameHook: ((renderer: THREE.WebGLRenderer, draw: () => void) => void) | null;
  frameShed: { shed(): boolean; restore(): boolean } | null;
}

export interface GfxInstallDeps {
  sceneManager: GfxSceneHost;
  controller: GfxController;
  /** Where `__ac.gfx` is set (main.ts passes debugBag(): a detached object on a deployed page). */
  debugBag?: Record<string, unknown>;
  /** The world state effects read (main.ts: createGfxWorldEnv). Default NULL_ENV. */
  env?: GfxWorldEnv;
  /** Test seams. */
  setShaderExtension?: (fn: RetailShaderExtension | null, cacheKey?: string) => void;
  pipeline?: GfxPipeline;
  registry?: RetailShaderRegistry;
  /** The effect phases (default GFX_FEATURES). */
  features?: readonly GfxFeatureInstaller[];
}

export interface GfxInstallation {
  readonly pipeline: GfxPipeline;
  readonly shader: RetailShaderRegistry;
  readonly runtime: GfxRuntime;
  /** Whether the pipeline is attached now (active is not 'classic'). */
  readonly attached: boolean;
  /** Detach everything and stop following the controller. */
  uninstall(): void;
}

/** Debug handle (`__ac.gfxDebug`, debug pages only: debugBag is a detached object on a deployed page). */
export const GFX_DEBUG_TOOLS = 'gfxDebug';

export interface GfxDebugTools {
  /** Force the shader scaffold's raw-light branch (gfx-ab `fx:raw`); see RetailShaderRegistry.debugForceRawLight. */
  forceRawLight(on: boolean): void;
  /** The scaffold uniforms as last set. */
  scaffold(): { dwRawLight: number; dwCeiling: number };
  /** Weapon lights on or off (gfx-ab `fx:lights-static`: the outdoor statics alone). On again at uninstall. */
  weaponLights(on: boolean): void;
}

/** The effect phases, in install order: Phase 1, Phase 2, Phase 3. */
export const GFX_FEATURES: readonly GfxFeatureInstaller[] = [installLook, installPost, installLights];

export function installEnhancedGraphics(deps: GfxInstallDeps): GfxInstallation {
  const { sceneManager: host, controller } = deps;
  const setExt = deps.setShaderExtension ?? setRetailShaderExtension;
  const worldEnv = deps.env ?? NULL_ENV;
  const env = (): GfxWorldEnv => worldEnv;
  const pipeline = deps.pipeline ?? new GfxPipeline({
    scene: () => host.scene, camera: () => host.camera, state: () => controller.get(), env,
  });
  const registry = deps.registry ?? createRetailShaderRegistry();
  const hook = (renderer: THREE.WebGLRenderer, draw: () => void): void => pipeline.renderFrame(renderer, draw);
  const fanout = new GfxEffectsFanout(env);
  let attached = false;

  // The scaffold's uniforms come first in every Enhanced frame, before any phase's hook. After the frame
  // they go back to the defaults: they are shared by every Enhanced retail program, and a retail-lit draw
  // outside this frame (the main-thread portal-space renderer while the world draw is skipped) must take
  // the retail line, not this frame's raw branch and ceiling.
  pipeline.addFrameHook({ id: 'scaffold', before: (ctx) => registry.updateScaffold(ctx), after: () => registry.resetScaffold() });

  const runtime: GfxRuntime = {
    pipeline,
    shader: {
      add(step) {
        const remove = registry.add(step);
        // A step added or removed while attached changes the program set: re-key every retail program.
        if (attached) setExt(registry.extension(), registry.cacheKey());
        return () => { remove(); if (attached) setExt(registry.extension(), registry.cacheKey()); };
      },
    },
    env,
    onEffects: (fn) => fanout.subscribe(fn),
  };

  const follow = (s: GfxState): void => {
    const want = s.active !== 'classic';
    if (want !== attached) {
      attached = want;
      if (want) {
        setExt(registry.extension(), registry.cacheKey());
        host.frameHook = hook;
      } else {
        try {
          fanout.emit(NO_EFFECTS); // features undo their side effects first
        } finally {
          if (host.frameHook === hook) host.frameHook = null;
          setExt(null);
          registry.resetScaffold();
          pipeline.dispose();
        }
        return;
      }
    }
    if (attached) fanout.emit(s.effects);
  };

  for (const install of deps.features ?? GFX_FEATURES) install(runtime);

  const debugTools: GfxDebugTools = {
    forceRawLight(on) { registry.debugForceRawLight = on; },
    weaponLights(on) { setWeaponLightsEnabled(on); },
    scaffold: () => ({ dwRawLight: registry.scaffold.dwRawLight.value, dwCeiling: registry.scaffold.dwCeiling.value }),
  };

  host.frameShed = { shed: () => controller.shed(), restore: () => controller.restore() };
  const unsubscribe = controller.subscribe(follow);
  follow(controller.get());
  if (deps.debugBag) {
    deps.debugBag[GFX_DEBUG_HANDLE] = controller;
    deps.debugBag[GFX_DEBUG_TOOLS] = debugTools;
  }

  return {
    pipeline,
    shader: registry,
    runtime,
    get attached() { return attached; },
    uninstall() {
      unsubscribe();
      follow({ ...controller.get(), active: 'classic' });
      if (host.frameShed) host.frameShed = null;
      if (deps.debugBag && deps.debugBag[GFX_DEBUG_HANDLE] === controller) delete deps.debugBag[GFX_DEBUG_HANDLE];
      if (deps.debugBag && deps.debugBag[GFX_DEBUG_TOOLS] === debugTools) delete deps.debugBag[GFX_DEBUG_TOOLS];
      setWeaponLightsEnabled(true);
    },
  };
}
