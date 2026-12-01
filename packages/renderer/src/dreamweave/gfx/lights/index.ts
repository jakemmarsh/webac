/**
 * Enhanced Graphics Phase 3: outdoor lamps and torches, and elemental-weapon lights.
 *
 * - Outdoor statics: the streamer's world hooks feed `staticLightIndex` (staticLights.ts) at load time,
 *   whatever the preset; this installer only gives it the Setup lookup.
 * - Weapons: WeaponLightTracker (weaponLights.ts) finds glowing wielded items from the server objects.
 * - Each Enhanced frame (`prepareLights`, run once per frame from whichever asks first: the scaffold's
 *   `needsRawLight` or this phase's frame hook): update the camera's matrices, gather the candidates (no
 *   static light while the viewer is in a sealed interior), pick the nearest DW_L_MAX, and upload them
 *   with the daylight gain (lightSet.ts). After the frame (`endFrame`) the uniforms go back to nothing,
 *   so a retail-lit draw outside the Enhanced frame reads no light.
 * - The step (`lights`) is compiled into every Enhanced program and switched by uniforms only: with the
 *   effect off, or no light near, `dwLCount` is 0 and the scaffold keeps the retail line.
 */
import type { GfxEffects } from '../contract.js';
import type { GfxWorldEnv } from '../env.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { GfxFeatureInstaller } from '../runtime.js';
import { createLightsStep, daylightGain, DW_L_MAX, LightPicker, writeLightUniforms } from './lightSet.js';
import { staticLightIndex, type StaticLightIndex, type WorldLight } from './staticLights.js';
import { WeaponLightTracker } from './weaponLights.js';

/**
 * Debug switch (gfx-ab `fx:lights-static`, through `__ac.gfxDebug.weaponLights`): with weapon lights off,
 * only the outdoor statics are uploaded, so a capture isolates the lamp path from the measuring
 * character's own weapon. On by default; install.ts puts it back on at uninstall.
 */
let weaponLightsOn = true;
export function setWeaponLightsEnabled(on: boolean): void { weaponLightsOn = on; }
export function weaponLightsEnabled(): boolean { return weaponLightsOn; }

/** The per-frame state of the light set. Exported for tests. */
export class LightsFrame {
  readonly weapons = new WeaponLightTracker();
  private lastFrame = -1;
  private count = 0;
  private readonly picker = new LightPicker(DW_L_MAX);
  private readonly picked: WorldLight[] = [];
  /** The weapons' sink: straight into the picker (no candidate array). */
  private readonly toPicker = { push: (l: WorldLight): void => this.picker.offer(l) };

  constructor(private readonly statics: Pick<StaticLightIndex, 'all'>) {}

  /** This frame's light count (0 before any prepare). */
  get live(): number { return this.count; }

  /** Build and upload this frame's set once; later calls in the same frame return the same count. */
  prepare(ctx: GfxFrameContext): number {
    if (ctx.frame === this.lastFrame) return this.count;
    this.lastFrame = ctx.frame;
    if (!ctx.effects.lights) {
      if (this.weapons.count) this.weapons.reset();
      return this.count = writeLightUniforms([], null, 0);
    }
    const env = ctx.env;
    // The uniforms are view space: the camera must be this frame's, not the last draw's.
    ctx.camera.updateMatrixWorld();
    const cam = ctx.camera.matrixWorld.elements;
    const picker = this.picker;
    picker.reset(cam[12], cam[13], cam[14], DW_L_MAX);
    if (!env.sealedInterior()) {
      const all = this.statics.all();
      for (let i = 0; i < all.length; i++) picker.offer(all[i]);
    }
    if (weaponLightsOn) this.weapons.collect(env, ctx.frame, this.toPicker);
    else if (this.weapons.count) this.weapons.reset();
    return this.count = writeLightUniforms(picker.picked(this.picked), ctx.camera.matrixWorldInverse, daylightGain(env.sun()));
  }

  /**
   * After the frame's world draw: put the light uniforms back to nothing, so a retail-lit program drawn
   * outside the Enhanced frame (the main-thread portal-space renderer, which has its own camera) never
   * reads this frame's world-camera lights. The next frame prepares again.
   */
  endFrame(): void {
    this.lastFrame = -1;
    this.count = writeLightUniforms([], null, 0);
  }

  /** Back to nothing (lights off, or Classic). */
  reset(): void {
    this.weapons.reset();
    this.endFrame();
  }
}

export const installLights: GfxFeatureInstaller = (rt) => {
  staticLightIndex.setResolver((id) => rt.env().loadSetupModel(id));
  const frame = new LightsFrame(staticLightIndex);
  rt.shader.add(createLightsStep((ctx) => frame.prepare(ctx)));
  rt.pipeline.addFrameHook({ id: 'lights', before: (ctx) => { frame.prepare(ctx); }, after: () => frame.endFrame() });
  rt.onEffects((e: Readonly<GfxEffects>, _env: GfxWorldEnv) => {
    if (!e.lights) frame.reset();
  });
};
