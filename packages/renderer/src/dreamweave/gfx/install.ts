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
 */
import type * as THREE from 'three';
import { setRetailShaderExtension, type RetailShaderExtension } from '../../models/RetailLighting.js';
import { GFX_DEBUG_HANDLE, type GfxController, type GfxState } from './contract.js';
import { GfxPipeline } from './GfxPipeline.js';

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
  /** Test seams. */
  setShaderExtension?: (fn: RetailShaderExtension | null, cacheKey?: string) => void;
  pipeline?: GfxPipeline;
}

export interface GfxInstallation {
  readonly pipeline: GfxPipeline;
  /** Whether the pipeline is attached now (active is not 'classic'). */
  readonly attached: boolean;
  /** Detach everything and stop following the controller. */
  uninstall(): void;
}

/**
 * Phase 0's retail shader step: none yet. Installing it still gives every retail program its own
 * Enhanced cache key, so Classic and Enhanced programs never share one; the effect phases put
 * their shader steps here.
 */
export const enhancedRetailShader: RetailShaderExtension = () => {};
export const ENHANCED_SHADER_CACHE_KEY = 'gfx0';

export function installEnhancedGraphics(deps: GfxInstallDeps): GfxInstallation {
  const { sceneManager: host, controller } = deps;
  const setExt = deps.setShaderExtension ?? setRetailShaderExtension;
  const pipeline = deps.pipeline ?? new GfxPipeline({
    scene: () => host.scene, camera: () => host.camera, state: () => controller.get(),
  });
  const hook = (renderer: THREE.WebGLRenderer, draw: () => void): void => pipeline.renderFrame(renderer, draw);
  let attached = false;

  const follow = (s: GfxState): void => {
    const want = s.active !== 'classic';
    if (want === attached) return;
    attached = want;
    if (want) {
      setExt(enhancedRetailShader, ENHANCED_SHADER_CACHE_KEY);
      host.frameHook = hook;
    } else {
      if (host.frameHook === hook) host.frameHook = null;
      setExt(null);
      pipeline.dispose();
    }
  };

  host.frameShed = { shed: () => controller.shed(), restore: () => controller.restore() };
  const unsubscribe = controller.subscribe(follow);
  follow(controller.get());
  if (deps.debugBag) deps.debugBag[GFX_DEBUG_HANDLE] = controller;

  return {
    pipeline,
    get attached() { return attached; },
    uninstall() {
      unsubscribe();
      follow({ ...controller.get(), active: 'classic' });
      if (host.frameShed) host.frameShed = null;
      if (deps.debugBag && deps.debugBag[GFX_DEBUG_HANDLE] === controller) delete deps.debugBag[GFX_DEBUG_HANDLE];
    },
  };
}
